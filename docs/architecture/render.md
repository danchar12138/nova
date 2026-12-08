# render：内置渲染管线（lib/nova/render + lib/shaders/nova）

内置管线完全用公共 API 写成（PLAN D4）：`Renderer` 是一个 TypeScript 类，用 `RenderGraph`、`ComputePipeline`、`GraphicsPipeline` 和纹理搭起来；着色器是 `lib/shaders/nova/*.slang`。`nova lint` 的 `open-pipeline` 规则保证 `lib/nova/render` 不引用 `nova-native`，引擎 C++ 不点名着色器文件。游戏代码能写出同样的管线（示例 16 在内置管线之后加了自己的后处理 pass）。

## 约定

右手系、+Y 向上、相机看向 −Z；矩阵列主序（Slang 里写 `mul(M, v)`）；深度用 reverse-Z、无限远（near = 1）；单位是米；光照用物理单位（方向光和环境光是勒克斯，点光源和聚光灯是坎德拉）；曝光倍数 1 时漫反射白 = 1.0。

## 一帧的 pass 顺序（`nova ctl graph` 能看到，每个 pass 有 gpu_ms）

| pass | 着色器 / 作用 |
|---|---|
| cull | `cull.slang`：GPU 视锥剔除。每个视图（0 = 相机，1–4 = 阴影级联）写一份 DrawIndirect 记录和可见实例列表。 |
| shadows | `shadow.slang`：级联阴影贴图，每级联一次间接绘制。 |
| visibility | `visibility.slang`：可见性缓冲（实例 id + 三角形 id，`rg32uint`）和深度；每个视图一次 `drawIndirect`。 |
| resolve | `resolve.slang`：按像素重建重心坐标、采样材质贴图、计算 PBR（`lighting.slang`：GGX + 多重散射能量补偿、DFG LUT、点光/聚光/方向光、CSM、IBL）和运动向量。 |
| lightcull | `lightcull.slang`：局部灯分簇（见下节「分簇灯光」）；灯少于 16 盏时不运行。 |
| forward | `forward.slang`：透明物体和 `SlangMaterial`，按距离从远到近；用户着色器 `import nova.forward` 实现 `IMaterial.evaluate`。之后再画一遍同样的物体写运动向量。 |
| taa | `taa.slang`：抖动投影（Halton 16）、历史重投影、邻域夹取；默认开（`renderer.antialiasing = "taa"`）。 |
| exposure | `exposure.slang`：可选自动曝光（默认关，显式配置优先）。 |
| tonemap | `tonemap.slang`：ACES（Hill 拟合，**默认**）/ ACES 2.0（可选，`ACES2ToneMapping`，见 [post.md](post.md#色调映射)）/ AgX / Khronos Neutral / 线性；输出 SDR sRGB，或 scRGB（`hdr=on`）。 |
| present | 把画布显示到窗口；`new Renderer({ present: false })` 时不加，由游戏自己的 `RenderGraph` 呈现。 |

## 实例与剔除

**纹理格式与法线贴图**：材质的贴图可以是 rgba8，也可以是块压缩的 `bc7`（颜色/数据，sRGB 用 `bc7srgb` 视图）、`bc5`（法线）、`bc4`（单通道）；`GpuResources.getTexture` 对压缩纹理直接上传整条 mip 链，不在 JS 里生成 mip。BC5 法线贴图只有 x、y：`packMaterial` 在法线槽的纹理是 `bc5` 时给材质标志位 8（`kMatNormalRG`），`surface.slang`、`forward.slang`、`rtscene.slang` 读法线时通过 `common.slang` 的 `matNormalFromSample` 用 `sqrt(1 - x² - y²)` 重建 z（在乘 `normalScale` 之前）。其它读法线的路径（贴花、细节法线）不支持 BC5。glTF 贴图默认压缩，见 asset.md。

场景遍历后每个网格写一条 `InstanceData`（世界矩阵、上一帧矩阵、法线矩阵、包围球、顶点/索引缓冲的描述符下标、材质、标志位）。标志位：1 双面、2 镜像（负行列式）、4 仅背面、8 接收阴影、16 投射阴影、32 主视图（不透明）。静态场景用哈希签名（网格 id、世界版本、材质/几何版本、投射/接收标志、InstancedMesh 的版本和数量）复用上一帧的实例缓冲，CPU 几乎不花时间。

**增量打包（P6，ADR 0009）**：渲染器保留 `instStore` 和每个网格的槽位（起点、数量、版本、是否在动）；布局哈希不变时只重打包世界版本变化的网格和被 `addUpdateRange` 标记的 `InstancedMesh` 实例，只上传脏的 32 实例块，阴影投射体和前向物体缓存只在受影响时重建。

## HDR

`hdr=on`（或 `hdr=auto` 且显示器是 HDR10）时多一块 `rgba16float` 画布，线性 Rec.709（scRGB，1.0 = 80 nit）；漫反射白 203 nit，峰值 1000 nit 之上软压缩。`nova ctl screenshot hdr=true` 写 EXR（未压缩半精度）。着色器里有 HDR10 PQ（Rec.2020）输出路径，目前只验证了 scRGB。

## 已知限制（记录在 ADR 0007）

- 没有 HZB 遮挡剔除、分簇光照、网格着色器路径和 BC7 压缩（贴图是 RGBA8 + mip）。
- InstancedMesh 的运动向量用当前世界矩阵当上一帧（`VirtualMesh` 例外：保留上一次打包的矩阵，见 vgeo.md；粒子和拖尾把自己的运动写进运动矢量，见 environment.md）；透明物体不写运动向量。蒙皮/变形网格的运动向量包含形变（上一帧的变形位置，见 [anim.md](anim.md)）。
- HDR 呈现只在显示 `rgba16float` 纹理时走 HDR 交换链；自定义呈现者在 HDR 显示器上需要自己处理。
- `renderer.info.culled` 在 GPU 剔除下恒为 0；任何改动都会让 CPU 重新打包全部实例。
- 默认 ACES 是 Hill 拟合；`renderer.toneMapping = ACES2ToneMapping`（或 nova.json `"render": { "toneMapping": "aces2" }`）换成 ACES 2.0 输出变换（post.md）。

## 超分、帧生成与低延迟（P5，ADR 0008）

渲染分辨率和显示分辨率分开：可见性、深度、HDR 颜色、运动矢量在 `renderScale` × 输出尺寸，TAA 历史、色调映射和画布在输出尺寸。`upscaler=` 选择升采样器：

| 值 | 作用 |
|---|---|
| `taa`（默认） | 自研 TAA，原生分辨率；`renderScale < 1` 时同时升采样（TAAU，`taa.slang`） |
| `dlss` | Streamline DLSS 超分，`quality=dlaa/quality/balanced/performance/ultra`，渲染分辨率由驱动给出 |
| `fsr` | FidelityFX FSR 3.1 超分（任何 D3D12 显卡），比例 1/1.5、1/1.7、1/2、1/3 |
| `auto` | NVIDIA RTX → DLSS，其他 → FSR，否则 TAA |
| `off` | 不抗锯齿 |

`framegen=2x/3x/4x` 需要 DLSS-G（RTX 40 起 2 倍，RTX 50 起最多 4 倍），`reflex=on` 打开 Reflex 打点和低延迟睡眠；帧生成自动要求 Reflex。配置面在 `nova run` 参数和 nova.json 的 `render`（`upscaler`、`quality`、`frameGeneration`、`reflex`），脚本里读 `renderConfig`，渲染器上有 `upscaler`、`quality`、`frameGeneration`、`renderScale` 属性。Streamline 只在非无头、NVIDIA、且请求了 dlss/auto/帧生成/Reflex 时加载。

一帧里升采样器占的位置是原来的 `taa` pass（图里叫 `upscale`）。DLSS 和 FSR 由原生命令 `streamline.frame` / `fsr.frame` 执行（`engine/app/src/upscaling.cpp`，抖动、预曝光、相机矩阵和资源由渲染器在 `packUpscalerConstants` 里打包）；帧生成还需要深度和运动矢量的标记，不论升采样器是谁都会提交。

- **UI**：`renderer.ui = texture` 在色调映射之后合成界面；有 UI 层时场景先写入 HUD-less 目标（`renderer.hudlessTexture`）。HUD-less 和 UI 在同一帧标记给 DLSS-G。示例 17。
- **动态分辨率**：`renderer.frameBudget = 1000 / 60` 之类（毫秒，GPU 时间）；渲染器读 `gpu.timing`，调整 `renderScale`（1/64 步长，不低于 `minRenderScale`，默认 0.5）。示例 18。
- **报告**：`nova bench <项目> windowed=1` 报告渲染帧率、显示帧率（Streamline 的实际呈现帧数，与 DXGI PresentCount 互相核对）和 Reflex 延迟；`nova doctor` 报告 Streamline 的 DLSS、帧生成、Reflex 是否可用以及 FSR。
- **退出**：先关闭帧生成，再多呈现几帧，然后 `slShutdown`，最后释放交换链和设备（PLAN 附录 A.2）；调试层零错误、零存活对象。

## 高端光栅与参考路径追踪器（P7，ADR 0010）

`renderer.mode = "raster" | "reference"`（运行选项 `mode=`、`spp=N`、`view=`、`res=WxH`）。光栅模式里每个功能都有名字和开关，设置面是渲染器上的属性，也可以写在 nova.json 的 `render` 里（`gi`、`ao`、`ssr` 是对象，`rtReflections`、`rtShadows` 是布尔值，`debugView` 是名字）。

| 功能 | 在哪里 | 做什么 |
|---|---|---|
| 参考路径追踪器 | `reference.ts`、`pathtrace.slang`、`rtscene.slang` | 累积式路径追踪（DXR 1.1 内联光线查询），支持 P4 的材质子集、全部灯光类型、环境光和 IES；相机、灯光或场景变化会清零累积。`spp=N` 收敛后退出；`render.sampleOffset` 换一段采样序号，得到独立的估计（P7-3 用）。固定机位的场景（`view=`）才能收敛：轨道相机和随时间变化的光照函数永远不会收敛。蒙皮网格不进追踪（需要 GPU 变形后的顶点）。 |
| 材质扩展贴图 | `pbr.slang`、`common.slang`、`gpuscene.ts` | `MaterialData` 的纹理槽 5/8/9 是打包的清漆、层（透射/虹彩/镜面）、光泽贴图，`applyMaterialLayerTextures` 逐像素乘因子；`uvRot[3]`（原 `modelParams2`、`reserved`）存每槽的 `KHR_texture_transform` 旋转，所有采样处走 `matSlotUv`。 |
| DDGI | `ddgi.ts`、`ddgi_trace/blend.slang`、`ddgidata.slang` | 相机跟随的 3 级探针网格（间距 3 m、×4、×4；每级 24×12×24），每探针每帧 64 条光线，八面体编码的辐照度（8×8）和可见度（12×12）图集，滞后 0.97；环形寻址，探针格变化时重置；第 c 级每 2^c 帧更新一次。漫反射间接光、天空可见度（给镜面遮蔽）都读它。`renderer.gi`。 |
| GTAO | `ao.ts`、`gtao*.slang` | 线性深度 → 切片地平线搜索（含弯曲法线）→ 5×5 深度感知模糊；多次反弹近似在 resolve 里。`renderer.ao`。 |
| 反射 | `rtreflect.slang`（光追）、`ssr.ts` + `ssr.slang` + `hiz.slang`（回退） | 有光追硬件：每像素一条 GGX 可见法线采样的光线（粗糙度 < 0.65，0.5–0.65 渐隐到探针和环境光），命中点用直接光 + DDGI 着色。无光追或 `rayTracedReflections = false`：**分层 SSR**——深度的 Hi-Z 金字塔（保留最近值）上行进，空格子在粗层级跳过，到表面附近回到第 0 层；颜色取自上一帧（按世界位置重投影）。`renderer.rayTracedReflections`、`renderer.ssr`。 |
| 阴影 | `rtreflect.slang`（光追）、`shadows.ts`、`shadowdata.slang`（回退） | 有光追硬件：太阳每像素一条射向日盘的光线（半影来自太阳角半径，TAA 平均）、`castShadow` 的前 8 盏局部灯每盏一条射向发光体随机点的光线；TLAS 实例掩码第 1 位 = 投射阴影，所以 `castShadow = false` 的网格不遮挡。场景里有透明物体（前向 pass 需要阴影贴图）、没有光追或 `rayTracedShadows = false` 时回退到 4 级 CSM + PCSS（`sun.shadow.softness`）+ 屏幕空间接触阴影。**未追踪的投射体**（`Mesh.traced = false`，`Vegetation` 默认如此，不在 TLAS 里）在光追太阳阴影下用**补充阴影图**：只有这些实例（实例标志 128）画进 4 级 CSM（`CascadedShadows.supplement`），resolve 里太阳可见度 = 光追射线 × `sunShadowLite`（4 次旋转抖动采样、固定 1.5 texel 滤波，无 PCSS、无接触阴影）；场景里没有未追踪投射体时不画阴影图，零开销。B7 约 +0.4 ms（阴影遍 0.3、resolve 0.15）。 |
| 灯光 | `lightfn.slang`、`ies.ts` | `RectAreaLight`（漫反射用精确的多边形形状因子，镜面用代表点）、`PointLight.radius`（球形灯）、IES（`parseIes`，LM-63 C 类 → r32float 纹理）、聚光灯 `cookie`、`light.lightFunction(t)`（每帧乘数）。 |
| 贴花 | `decals.ts`、`decals.slang`、`scene/decal.ts` | `Decal` 是一个盒子，把贴图投到盒内的不透明表面（改基色、法线、粗糙度、金属度、自发光）；CPU 把盒子按 16×16 像素分块，resolve 只读自己分块的列表；上限 256 个。 |
| 屏幕空间折射 | `refraction.ts`、`refract_chain.slang`、`forward.slang` | `MeshPhysicalMaterial.transmission > 0` 的物体走前向 pass，先把不透明场景拷成 6 级逐级模糊的链，按折射后的屏幕位置和粗糙度查找；厚度偏移出射点，`attenuationColor/Distance` 做 Beer-Lambert 吸收。透明物体后面看不到别的透明物体。 |
| 后处理 | `post.ts`、`post/`（P7-6） | 见 [post.md](post.md)。 |
| 大气、体积雾 | `atmosphere.ts`、`fog.ts` | 见本节末尾的说明。 |
| 调试视图 | `renderer.debugView` | `normal`、`albedo`、`material`、`position`、`uv`、`instance`、`triangle`、`geometric-normal`、`gi`、`gi-coverage`、`ao`、`emission`、`depth`、`motion`、`decals`（贴花分块的数量热力图）、`roughness`、`metalness`、`occlusion`（材质的遮蔽贴图）、`opacity`（基色 alpha）。第一个渲染器还把它登记成参数 `render.debug`：`nova ctl set render.debug=normal`，`render.debug=off` 关闭（其余 `render.*` 参数见 [ctl.md](ctl.md)）。去噪前后对比、路径追踪样本数没有做成视图（需要新 pass 或改降噪流程）；路径追踪的累积帧数可读 `renderer.ptSamples`。 |

**一帧里的位置**：cull → visibility → ao（含 Hi-Z）→ gi（探针追踪与混合）→ resolve（材质、光照、光追阴影与反射、贴花）→ forward（折射在这里拷贝不透明场景；有混合物体且雾/空气透视开着时，效果栈里到雾为止的部分在画混合物体之前提前运行，见 atmosphere.md）→ 效果栈（剩余部分）→ TAA/超分 → exposure → post → tonemap。

**EnvData**（`envlight.slang`，112 字节，resolve 和 forward 都读；字段顺序以 `envlight.slang` 为准）：槽 14 DDGI 数据、15 线性深度、16 贴花缓冲、17 折射表、18 SSR 表、19 虚拟几何表、20 混合模式目标表、24 雾/空气透视表（`haze`，混合物体的前向着色用，没有时为 0xffffffff）。resolve 的参数块已满（128 字节），新增的缓冲都经 EnvData 的下标传递。

**已知限制**：贴花和折射只在光栅模式；参考追踪器没有贴花、折射和蒙皮网格；DDGI 在比最粗级探针间距还窄的峡谷里会漏光（B2 机位 c 的主要误差来源）；光追阴影不看 `castShadow = false` 的网格，但 DDGI 和参考追踪器看所有网格；未追踪的网格（植被）只在太阳阴影里出现（补充阴影图），不在局部灯阴影、反射、GI 里，也不在 `mode=pt` 的二次顶点上。

## 虚拟化几何（P8，ADR 0011）

虚拟网格（`VirtualMesh`）和普通网格画进同一张可见度缓冲（`rg32uint`，x 最高位为 1 表示虚拟几何），解算 pass 读回三角形，所以光照、后处理、DLSS 与普通网格一致；完整设计见 [vgeo.md](vgeo.md)。一帧里的位置：普通 cull/visibility 之后，簇遍历 + 两遍遮挡 + mesh shader 光栅写进同一张可见度和深度缓冲，随后 resolve。`EnvData` 槽 19 是虚拟几何表（簇、页表、页池、可见表、实例）。已知限制：虚拟网格不进光追阴影/反射/DDGI。

## 混合光追（P9，ADR 0012）

`mode=hybrid`：光栅的可见度缓冲（visibility buffer）负责可见性，光线追踪负责光照，降噪后再合成。一帧里的位置：cull → visibility → restir（光源网格 + 两遍重采样）→ ao/gi 更新 → resolve（混合分支）→ 降噪 → 合成 → forward → …

| 部分 | 文件 | 做什么 |
|---|---|---|
| 信号与表 | `hybrid.slang`、`hybrid.ts` | resolve 写出 5 张图：漫反射信号、镜面信号（YCoCg，归一化命中距离）、法线+粗糙度、viewZ、漫反射/镜面因子（反照率与菲涅尔近似）、自发光；贴图都经一张堆索引表（`EnvData.hybrid`，槽 20）传递，槽位见 `hybrid.slang`。信号乘了曝光。 |
| 光追光照 | `resolve.slang`、`rtreflect.slang` | 太阳/局部灯阴影射线；GGX 可见法线采样的反射（粗糙度 < 1.01，命中点用直接光 + DDGI）；`traceDiffuseGi` 一条余弦射线（半径 `aoRadius`）得到一次反弹，替换 DDGI 的漫反射辐照；RTAO 是同一条射线只取遮挡。 |
| ReSTIR DI | `restir.ts`、`restirdata.slang`、`restir_grid/a/b.slang` | 光源 = `LightCloud` 的点灯 + 自发光网格的三角形。相机居中的 64×32×64 格网（格 4 m，每格最多 96 盏灯）由原子操作填充；pass A：格内均匀抽候选、1 条阴影射线、与上一帧的 reservoir 做时间复用（解析运动矢量）；pass B：3 个空间邻居、最终阴影射线、着色成漫反射/镜面两张光照图。自己写而不是 RTXDI：格网把 10 万盏近程灯的候选成本限制在每格数十盏。 |
| NRD | `nrd.cpp`、`nrd.h`、`hybrid.ts` | REBLUR_DIFFUSE_SPECULAR，DXIL 静态库经 NVRHI 运行（没有 NRI）；`nativePass "nrd.denoise"` 73 个值（尺寸、帧号、重置、抖动、W2V/V2C 矩阵及上一帧）。viewZ 向前为负，天空 1e30。 |
| DLSS 光线重建 | `streamline.cpp`、`upscaling.cpp` | 把带噪的合成结果加引导（漫反射/镜面反照率、法线+粗糙度）交给 DLSS RR，跳过 NRD 与合成；窗口 + DLSS 时默认。 |
| 加速结构 | `accel.ts`、`gpu.ts` | TLAS `allowUpdate`；实例布局不变时原地更新；形变（蒙皮/变形）网格的 BLAS 允许更新、每帧 refit；新网格才建 BLAS。没有 BLAS 压缩（nvrhi 的压缩依赖 RTXMU）。 |

**bindless UAV 规则**：只通过堆索引使用的资源要有一次"touch"派发（`touch.slang` 管 SRV 状态，`hybrid_touch.slang` 用具名 RW 参数管 UAV 状态），否则 GPU 层不知道它们被用到。

**已知限制**：NRD 路径没有 SIGMA，太阳阴影半影比 RR 路径软；光源网格由原子操作填充，列表顺序每次不同，所以混合模式的两次运行不逐像素一致（示例 32 的黄金图容差 0.09）；ReSTIR 只做直接光，间接光来自 DDGI + 一条漫反射射线；虚拟网格不进光追。

## 实时路径追踪（P10，ADR 0013）

`mode=pt` 在混合管线上换掉间接光：resolve pass 的标志位 128 让 `ptDiffuse`（余弦采样的一条路径）和 `ptSpecular`（GGX 可见法线采样的一条路径）代替混合模式的 `traceDiffuseGi` 和单次反射；路径顶点数由 EnvData 的 `ptBounces`（第 22 个字）传入。降噪、合成、DLSS 光线重建、ReSTIR DI 与混合模式完全相同（`hybridLike`）。

| 部分 | 文件 | 做什么 |
|---|---|---|
| 共用的路径代码 | `ptcore.slang` | `ptSampleBsdf`（瓣选择 + GGX VNDF/余弦混合采样 + 吞吐量更新）、`ptPath`（发射 + 每个顶点的 `directLight` + 反弹 + Russian roulette）、`ptDiffuse`/`ptSpecular`（实时用的入口）。`pathtrace.slang`（参考）和 `resolve.slang`（实时）都只调这里，不再有自己的采样代码。 |
| 静止累积 | `pt.ts`、`pt_accum.slang` | 视图键（相机视图/投影、灯、环境、场景版本、反弹数；去掉了抖动）不变时，resolve 写出的带噪帧加进 rgba32f 求和图（pass `ptaccum`，在降噪之前）；满 `accumulateAfter` 帧后 pass `ptshow` 把平均值写回 `hdr`（降噪被跳过，RR 路径仍走 upscale）。 |
| 虚拟网格代理 | `scene/virtualmesh.ts`、`api_vgeo.cpp` | `rayProxy()` 用容器烘焙时的程序化来源（种类、种子）重新生成约 8192 个三角形的同形状网格，作为 `rayOnly` 的实例化网格进场景收集；renderer 对 `rayOnly` 的槽位不设光栅标志（不进可见度缓冲、前向列表、阴影级联），但在 TLAS 里。 |

**一帧里的位置**：… → resolve → ptaccum → hybrid（降噪）→ ptshow → sky → forward → …

**白炉测试**（`bench/scenes/furnace`）：均匀天空 L = 1 里的白色粗糙/光滑电介质与金属球，能量守恒时和背景一样亮；两种模式在四个球上都等于背景（206/206，容差 ±1）。**已知限制**：路径在最大反弹处截断，不补 DDGI，所以 `bounces` 小时间接光偏暗；二次顶点对发光网格没有 NEE。


## 完整 OpenPBR 与材质（P11，ADR 0014）

所有光栅、混合、PT、参考模式共用一个 BSDF：`pbr.slang` 的 `evalLobes` = 基底漫反射（可带次表面的"包裹"项）+ GGX 镜面（各向同性/各向异性）+ 薄膜干涉 Fresnel + 清漆（电介质 GGX 瓣，对下层有能量衰减）+ 绒面（Charlie 分布 + Neubelt 可见性，DFG 表补偿）+ 头发（Marschner 式 R/TT/TRT + Kajiya-Kay 漫反射，着色模型 2）。`MaterialData` 是 128 个 float（512 字节）、10 个贴图槽；着色模型 `standard/skin/hair/eye/cloth`（`SkinMaterial`、`HairMaterial`、`EyeMaterial`、`ClothMaterial` 是预设）。

| 部分 | 文件 | 做什么 |
|---|---|---|
| 透射与次表面（路径追踪） | `ptcore.slang` | 电介质折射/反射（按 Fresnel 随机选）、Beer–Lambert 介质吸收（`transmissionColor` + `transmissionDepth`）；次表面 = 随机游走（每步按 `subsurfaceRadius` 和 `subsurfaceColor` 的体积系数，Chiang 反照率映射，最多 512 步，Russian roulette）。参考和实时 PT 共用。 |
| 透射（光栅） | `forward.slang` | 前向屏幕空间折射，厚度取 `transmissionThickness`（米）；混合/PT 模式在 resolve 里让相机光线穿过玻璃追踪。光栅模式的透射与参考相差最大（ADR 0014）。 |
| 视差与细节 | `matfx.slang` | 视差遮蔽映射（高度图 `heightMap` + `heightScale`，线性步进 + 二分）、细节法线（UDN 叠加 `detailNormalMap`，`detailNormalTiling`）、眼睛的虹膜视差（`EyeMaterial.irisDepth`，角膜 ior 1.376）。 |
| 皮肤（光栅） | `lighting.slang` | 次表面的包裹漫反射，宽度随 `subsurfaceRadius`；皮肤有第二个更光滑的镜面瓣（涂层）。 |
| MaterialX 导入 | `assets/materialx.ts` | `MaterialXLoader.load/parse` → `OpenPBRMaterial`：open_pbr_surface、standard_surface、gltf_pbr、UsdPreviewSurface，常量、image/tiledimage、normalmap、multiply；节点图里的噪声和数学节点跳过并给警告（**不生成 Slang**，ADR 0014）。 |
| 分层与混合 | `scene/layered.ts` | `mixMaterials(a, b, t, { map })`、`layerMaterials(base, [{ material, coverage }])`：在参数上插值，结果是一个 OpenPBRMaterial（四种模式都能渲染）。 |
| CPU 参考 | `tools/nova_tools/openpbr_ref.py` | B8 用：均匀天空 L = 1 下的球 + 可选太阳；天空项用方向反照率表，太阳项闭式，玻璃用解析的折射树；与参考路径追踪器比较（`flip_compare`）。 |

**B8**（`bench/scenes/b8-materials`）：九个球（漫反射、电介质、金属、各向异性、清漆、绒面、薄膜、透射、次表面），`nova.json` 的 `render` 里 `material` 选序号、`mtlx` 指向目录（每个材质一个 `.mtlx`）。**变形网格的 BLAS**：只有这一帧被蒙皮的网格才 refit（`GpuGeometry.skinStamp`），`SkinnedMesh.updateInterval` 让远处的群众隔帧蒙皮。

P12 的环境与特效（粒子、云、天气、海洋、地形、植被、气体、破坏）是 `renderer.effects` 里的屏幕空间效果和场景对象，见 [environment.md](environment.md)。

## 分簇灯光、前向运动向量与自定义材质（ADR 0023）

**分簇灯光**（`lights.ts`、`lightcull.slang`、`lightgrid.slang`、`lighting.slang`）：光栅和混合模式里 resolve 与 forward 的局部灯循环原来对每个像素遍历全部灯。现在 `lightcull` pass 把视锥切成 32 像素的屏幕块 × 32 个指数深度片（近平面到 `max(64×near, min(far, 250))` m，最后一片到无穷），每个簇按灯的编号升序列出射程够得着它的灯（无射程的方向光/矩形光/`range=0` 的灯进每个簇）；像素按自己的簇读列表，丢掉的灯贡献恰好为零，所以**结果与逐灯循环逐位相同**（B9 场景关闭/开启的 FLIP 均值 0.0、最大 0.0；示例 13、05、14、09、30、32 强制分簇后黄金图 FLIP 不变）。设置：`renderer.lightCulling = "auto" | "clustered" | "off"`（参数 `render.lightCulling`，nova.json `render.lightCulling`），`auto` 在灯数 ≥ `lightCullingMinLights`（16）时开启；正交相机或超过 16384 盏灯用普通循环。列表放不下的簇（容量约 `簇数×24` 条，至少 26 万条）标记为“用全部灯”，仍然正确只是慢。资源经 `EnvData.lightGrid`（槽 25）传递。**测量（RTX 5070 Ti Laptop，2560x1440，`bench/scenes/b9-clustered-lights`，4 m 射程的点灯）**：500 灯 GPU 32.7 → 6.9 ms，1500 灯 82.0 → 8.1 ms（resolve 79.1 → 4.9，lightcull 0.24），2000 灯 116.2 → 8.5 ms（lightcull 0.34）。光追阴影的局部灯仍只给前 8 盏；雾注入、ReSTIR、光追命中点的着色仍遍历全部灯。

**前向物体的运动向量**：`forward.slang` 的 `forwardPixel` 在 `kMotionFlag` 下只输出运动（uv 单位）和权重；渲染器在颜色绘制之后，按同样的顺序用 rg16float 的运动目标（alpha 混合，深度只测不写）再画一遍。权重 = `smoothstep(0.4, 0.6, 不透明度 × (1 − transmission))`：表面占像素亮度超过一半的地方接管运动向量，否则保留背后不透明物体的（混合两个向量对两边都不对，取占优者再让 TAA/DLSS 夹取）。`SlangMaterial` 不用改写，因为同一个 `psMain` 在另一条管线里换了输出。折射玻璃（transmission 1）不写运动，保留背景的。**验证**：TAA 下移动的半透明板，运动缓冲只在板的范围内非零（703..937 × 255..467，约 5 万像素），画面条纹清晰；DLSS 下没有在窗口里验证。Streamline 2.14.16 的 `sl_core_types.h` 有 `kBufferTypeTransparencyHint`、`kBufferTypeBiasCurrentColorHint` 等标记，但 `sl_dlss.h` 没有说明超分是否使用，当前 `streamline.cpp` 也不传，所以没有走提示路线（与 ADR 0021 一致）。

**自定义 `SlangMaterial` 为什么仍只走前向遍（没有做）**：可见性缓冲路径里材质由 `resolve.slang` 里写死的 `evalSurface`/`StandardMaterial` 数据驱动（读 `MaterialData` 和 10 个贴图槽，没有每材质的着色器入口）。让用户着色器进来需要：每个自定义材质一个 resolve 变体（按材质分桶的间接派发或把 `IMaterial.evaluate` 编进 resolve 的一个大 switch）、材质输入要从重心坐标重建（用户的 `evaluate` 现在拿插值后的顶点数据和屏幕导数）、混合/PT 模式的 G-buffer 与光追命中点着色也要认识它（路径追踪和参考追踪器用 `rtscene.slang` 自己的材质读取）。收益只有不透明自定义材质少一次前向绘制，而这类材质常有程序化动画（`i.time`、顶点相关的 alpha），本来就不能进光追。改动面大、风险高、收益小，所以不做。
