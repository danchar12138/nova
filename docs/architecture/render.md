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
| tonemap | `tonemap.slang`：ACES 2.0（**默认**，`ACES2ToneMapping`，见 [post.md](post.md#色调映射)）/ ACES（Hill 拟合）/ AgX / Khronos Neutral / 线性；输出 SDR sRGB，或 scRGB（`hdr=on`）、HDR10 PQ（`hdr=pq`），HDR 有自己的肩部曲线（[post.md](post.md#hdr-输出scrgb--hdr10-pqadr-0034)）。 |
| present | 把画布显示到窗口；`new Renderer({ present: false })` 时不加，由游戏自己的 `RenderGraph` 呈现。 |

## 实例与剔除

**纹理格式与法线贴图**：材质的贴图可以是 rgba8，也可以是块压缩的 `bc7`（颜色/数据，sRGB 用 `bc7srgb` 视图）、`bc5`（法线）、`bc4`（单通道）；`GpuResources.getTexture` 对压缩纹理直接上传整条 mip 链，不在 JS 里生成 mip。BC5 法线贴图只有 x、y：`packMaterial` 在法线槽的纹理是 `bc5` 时给材质标志位 8（`kMatNormalRG`），`surface.slang`、`forward.slang`、`rtscene.slang` 读法线时通过 `common.slang` 的 `matNormalFromSample` 用 `sqrt(1 - x² - y²)` 重建 z（在乘 `normalScale` 之前）。其它读法线的路径（贴花、细节法线）不支持 BC5。glTF 贴图默认压缩，见 asset.md。

场景遍历后每个网格写一条 `InstanceData`（世界矩阵、上一帧矩阵、法线矩阵、包围球、顶点/索引缓冲的描述符下标、材质、标志位）。标志位：1 双面、2 镜像（负行列式）、4 仅背面、8 接收阴影、16 投射阴影、32 主视图（不透明）。静态场景用哈希签名（网格 id、世界版本、材质/几何版本、投射/接收标志、InstancedMesh 的版本和数量）复用上一帧的实例缓冲，CPU 几乎不花时间。

**增量打包（P6，ADR 0009）**：渲染器保留 `instStore` 和每个网格的槽位（起点、数量、版本、是否在动）；布局哈希不变时只重打包世界版本变化的网格和被 `addUpdateRange` 标记的 `InstancedMesh` 实例，只上传脏的 32 实例块，阴影投射体和前向物体缓存只在受影响时重建。

## HDR

`hdr=on`（或 `hdr=auto` 且显示器是 HDR10）时多一块 `rgba16float` 画布，线性 Rec.709（scRGB，1.0 = 80 nit）；`hdr=pq` 时交换链和这块目标是 R10G10B10A2，内容是 ST.2084 码值（Rec.2020）。纸白（默认 203 nit）、峰值（默认 1000 nit 或显示器报告的值）、色调曲线、UI 合成、截图格式（scRGB 写 EXR，PQ 写 16 位 `.pq.png`）和验证见 [post.md](post.md#hdr-输出scrgb--hdr10-pqadr-0034)。

## 已知限制（记录在 ADR 0007）

- 没有 HZB 遮挡剔除、分簇光照、网格着色器路径和 BC7 压缩（贴图是 RGBA8 + mip）。
- InstancedMesh 的运动向量用当前世界矩阵当上一帧（`VirtualMesh` 例外：保留上一次打包的矩阵，见 vgeo.md；粒子和拖尾把自己的运动写进运动矢量，见 environment.md）；透明物体不写运动向量。蒙皮/变形网格的运动向量包含形变（上一帧的变形位置，见 [anim.md](anim.md)）。
- HDR 呈现只在显示 `rgba16float` 纹理时走 HDR 交换链；自定义呈现者在 HDR 显示器上需要自己处理。
- `renderer.info.culled` 在 GPU 剔除下恒为 0；任何改动都会让 CPU 重新打包全部实例。
- 默认色调映射是 ACES 2.0 输出变换（ADR 0034）；`renderer.toneMapping = ACESFilmicToneMapping`（或 nova.json `"render": { "toneMapping": "aces" }`）换回 Hill 拟合（post.md）。

## 超分、帧生成与低延迟（P5，ADR 0008）

渲染分辨率和显示分辨率分开：可见性、深度、HDR 颜色、运动矢量在 `renderScale` × 输出尺寸，TAA 历史、色调映射和画布在输出尺寸。`upscaler=` 选择升采样器：

| 值 | 作用 |
|---|---|
| `taa`（默认） | 自研 TAA，原生分辨率；`renderScale < 1` 时同时升采样（TAAU，`taa.slang`） |
| `dlss` | Streamline DLSS 超分，`quality=dlaa/quality/balanced/performance/ultra`，渲染分辨率由驱动给出 |
| `fsr` | FidelityFX FSR 3.1 超分（任何 D3D12 显卡），比例 1/1.5、1/1.7、1/2、1/3 |
| `auto` | 固定为 TAA，显式要求其他后端不回退（ADR 0097） |
| `off` | 不抗锯齿 |

`framegen=2x/3x/4x` 需要 DLSS-G（RTX 40 起 2 倍，当前引擎最大请求为 4 倍），`reflex=on` 打开 Reflex 打点和低延迟睡眠；帧生成自动要求 Reflex。配置面在 `nova run` 参数和 nova.json 的 `render`（`upscaler`、`quality`、`frameGeneration`、`reflex`），脚本里读 `renderConfig`，渲染器上有 `upscaler`、`quality`、`frameGeneration`、`renderScale` 属性。Streamline 只在非无头、NVIDIA、且请求了 dlss/帧生成/Reflex 时加载。

一帧里升采样器占的位置是原来的 `taa` pass（图里叫 `upscale`）。DLSS 和 FSR 由原生命令 `streamline.frame` / `fsr.frame` 执行（`engine/app/src/upscaling.cpp`，抖动、预曝光、相机矩阵和资源由渲染器在 `packUpscalerConstants` 里打包）；帧生成还需要深度和运动矢量的标记，不论升采样器是谁都会提交。

- **UI**：`renderer.ui = texture` 在色调映射之后合成界面；有 UI 层时场景先写入 HUD-less 目标（`renderer.hudlessTexture`）。HUD-less 和 UI 在同一帧标记给 DLSS-G。示例 17。
- **动态分辨率**：`renderer.frameBudget = 1000 / 60` 之类（毫秒，GPU 时间）；渲染器读 `gpu.timing`，调整 `renderScale`（1/64 步长，不低于 `minRenderScale`，默认 0.5）。示例 18。
- **报告**：`nova bench <项目> windowed=1` 报告渲染帧率、显示帧率（Streamline 的实际呈现帧数，与 DXGI PresentCount 互相核对）和 Reflex 延迟；`nova doctor` 报告 Streamline 的 DLSS、帧生成、Reflex 是否可用以及 FSR。
- **退出**：先关闭帧生成，再多呈现几帧，然后 `slShutdown`，最后释放交换链和设备（PLAN 附录 A.2）；调试层零错误、零存活对象。

## 高端光栅与参考路径追踪器（P7，ADR 0010）

`renderer.mode = "raster" | "reference"`（运行选项 `mode=`、`spp=N`、`view=`、`res=WxH`）。光栅模式里每个功能都有名字和开关，设置面是渲染器上的属性，也可以写在 nova.json 的 `render` 里（`gi`、`ao`、`ssr` 是对象，`rtReflections`、`rtShadows` 是布尔值，`debugView` 是名字）。

从 v3.19 起，`reference` 和静态 `pt` 对相机、已打包光源、环境和场景版本逐字比较，用本地递增修订号控制累积。`pt` 取未抖动投影，不把时间、帧号或前一帧矩阵计作相机改动。新增存储只保留最近一次的输入，不保存画面。场景资源变化仍需通过各自的版本机制报告。

场景可显式指定 `renderer.reference.fog = renderer.fog`，让离线路径追踪同一组公开的高度雾和局部 `FogVolume` 盒/椭球，含软边、重叠和项目提供的三维相对消光网格（[ADR 0133](../decisions/0133-density-grid-and-view-history.md)）。消光进入相机、续接和直接光阴影段；雾中天空只在考虑几何遮挡和剩余介质后入射。离线不使用实时雾距、遮天、灯光消光近似开关。reference 可将相机体散射与方向光或行星太阳的表面光子图同时运行；具有散射且含点光或聚光光子发射的组合仍显式报告不支持。自然太阳盘的水后雾续接使用相函数与普通/行星太阳圆锥的混合采样，吞吐量和纹理环境 MIS 使用同一完整 PDF，见 [ADR 0071](../decisions/0071-reference-planet-sun-fog-importance.md)。叶片、水和雾的多机位逐像素独立对照由 `tools/verify_reference_combined.py` 提供，物理尺度和独立求解器单位校验见 [ADR 0072](../decisions/0072-reference-combined-image-calibration.md)。共享布局在 `fogpack.ts`/`fogdata.slang`，离线介质实现为 `refmedium.slang`/`refheightfog.slang`，独立夹具与限制见 [ADR 0048](../decisions/0048-reference-local-media.md)、[ADR 0049](../decisions/0049-reference-fog-sky-escape.md) 和 [ADR 0050](../decisions/0050-reference-height-fog.md)。

| 功能 | 在哪里 | 做什么 |
|---|---|---|
| 参考路径追踪器 | `reference.ts`、`pathtrace.slang`、`rtscene.slang` | 累积式路径追踪（DXR 1.1 内联光线查询），支持 P4 的材质子集、全部灯光类型、环境光和 IES；相机、灯光或场景变化会清零累积。`spp=N` 收敛后退出；`render.sampleOffset` 换一段采样序号，得到独立的估计（P7-3 用）。固定机位的场景（`view=`）才能收敛：轨道相机和随时间变化的光照函数永远不会收敛。蒙皮网格不进追踪（需要 GPU 变形后的顶点）。 |
| 材质扩展贴图 | `pbr.slang`、`common.slang`、`gpuscene.ts` | `MaterialData` 的纹理槽 5/8/9 是打包的清漆、层（透射/虹彩/镜面）、光泽贴图，`applyMaterialLayerTextures` 逐像素乘因子；`uvRot[3]`（原 `modelParams2`、`reserved`）存每槽的 `KHR_texture_transform` 旋转，所有采样处走 `matSlotUv`。 |
| DDGI | `ddgi.ts`、`ddgi_trace/blend.slang`、`ddgidata.slang` | 相机跟随的 3 级探针网格（间距 3 m、×4、×4；每级 24×12×24），每探针每帧 64 条光线，八面体编码的辐照度（8×8）和可见度（12×12）图集，滞后 0.97；环形寻址，探针格变化时重置；第 c 级每 2^c 帧更新一次；混合 pass（`ddgi_blend.slang`）每个线程组把一块光线方向算一次放进 group shared，纹素只读它（别在每个纹素里重算：那曾占 gi pass 的大头）。漫反射间接光、天空可见度（给镜面遮蔽）都读它。`renderer.gi`。 |
| GTAO | `ao.ts`、`gtao*.slang` | 线性深度 → 切片地平线搜索（含弯曲法线）→ 5×5 深度感知模糊；多次反弹近似在 resolve 里。`renderer.ao`。 |
| 反射 | `rtreflect.slang`（光追）、`ssr.ts` + `ssr.slang` + `hiz.slang`（回退） | 有光追硬件：每像素一条 GGX 可见法线采样的光线（粗糙度 < 0.65，0.5–0.65 渐隐到探针和环境光），命中点用直接光 + 辐射缓存着色；命中点光滑时射线继续，**镜面链**（ADR 0030，见下"镜面链"）。无光追或 `rayTracedReflections = false`：**分层 SSR**——深度的 Hi-Z 金字塔（保留最近值）上行进，空格子在粗层级跳过，到表面附近回到第 0 层；颜色取自上一帧（按世界位置重投影）。`renderer.rayTracedReflections`、`renderer.ssr`。 |
| 局部光控制 | `renderer.ts`、`resolve.slang` | 不透明主表面由 `rayTracedShadows`、灯的 `castShadow` 和接收面的 `receiveLocalShadow`（默认开）共同决定。`receiveShadow` 仍控制太阳，前向没有同等局部光遮挡。见 [ADR 0102](../decisions/0102-local-shadow-controls.md)。 |
| 阴影 | `rtreflect.slang`（光追）、`shadows.ts`、`shadowdata.slang`（回退） | 有光追硬件：太阳每像素一条射向日盘的光线（半影来自太阳角半径，TAA 平均）、`castShadow` 的局部灯**没有数量上限**（Q7，ADR 0028）：像素的簇列表里够得着它的灯按未遮挡贡献加权，权重占比 ≥ 1/4 的灯（至多 2 盏）每帧追一条射向发光体随机点的光线，其余预算（共 4 条射线）按权重分层抽样，抽中的灯的可见度乘 `W/(R·w)`，没抽中的为 0（无偏估计，噪声交给累积与降噪）；够得着的灯 ≤ 4 盏时全部追踪（精确）。着色器 `lightshadow.slang`、`rtreflect.slang` 的 `traceLocalShadows`；**无光追时局部灯没有阴影**（回退只有太阳的 CSM，没有点光/聚光阴影图，这是文档化的限制）；TLAS 实例掩码第 1 位 = 投射阴影，所以 `castShadow = false` 的网格不遮挡。`rayTracedShadows = false` 时使用 4 级 CSM + PCSS（`sun.shadow.softness`）+ 屏幕空间接触阴影。前向物体使用完整级联图，不再关闭不透明物体的光追太阳阴影，见 [ADR 0101](../decisions/0101-sun-shadow-routing.md)。**未追踪的投射体**（`Mesh.traced = false`，`Vegetation` 默认如此，不在 TLAS 里）在光追太阳阴影下用**补充阴影图**：只有这些实例（实例标志 128）画进 4 级 CSM（`CascadedShadows.supplement`），resolve 里太阳可见度 = 光追射线 × `sunShadowLite`（4 次旋转抖动采样、固定 1.5 texel 滤波，无 PCSS、无接触阴影）；场景里没有未追踪投射体时不画阴影图，零开销。B7 约 +0.4 ms（阴影遍 0.3、resolve 0.15）。**植被有光追代理时（Q3，ADR 0031）**：近处的植物实例（`Mesh.shadowFromProxy`，实例标志 256）的太阳阴影由代理的光追射线给出，不再画进补充阴影图（只有没有代理覆盖的未追踪投射体才画）。 |
| 灯光 | `lightfn.slang`、`ies.ts` | `RectAreaLight`（漫反射用精确的多边形形状因子，镜面用代表点）、`PointLight.radius`（球形灯）、IES（`parseIes`，LM-63 C 类 → r32float 纹理）、聚光灯 `cookie`、`light.lightFunction(t)`（每帧乘数）。 |
| 贴花 | `decals.ts`、`decals.slang`、`scene/decal.ts` | `Decal` 是一个盒子，把贴图投到盒内的不透明表面（改基色、法线、粗糙度、金属度、自发光）；CPU 把盒子按 16×16 像素分块，resolve 只读自己分块的列表；上限 256 个。 |
| 屏幕空间折射 | `refraction.ts`、`refract_chain.slang`、`forward.slang` | `MeshPhysicalMaterial.transmission > 0` 的物体走前向 pass，先把不透明场景拷成 6 级逐级模糊的链，按折射后的屏幕位置和粗糙度查找；厚度偏移出射点，`attenuationColor/Distance` 做 Beer-Lambert 吸收。透明物体后面看不到别的透明物体。 |
| 后处理 | `post.ts`、`post/`（P7-6） | 见 [post.md](post.md)。 |
| 大气、体积雾 | `atmosphere.ts`、`fog.ts`、`fog_inject.slang`、`fog_reference.slang` | 体素雾（160×90×64）注入时太阳和局部灯用光线查询可见度（簇列表 + 每体素射线预算 + 时间重投影），太阳和局部灯穿过全局高度雾衰减；有光线查询时雾在光栅模式也自己维护加速结构（`renderer.fogRayActive`）。设计、默认值和度量见 [atmosphere.md](atmosphere.md) 与 ADR 0027。 |
| 调试视图 | `renderer.debugView` | `normal`、`albedo`、`material`、`position`、`uv`、`instance`、`triangle`、`geometric-normal`、`gi`、`gi-coverage`、`ao`、`emission`、`depth`、`motion`、`decals`（贴花分块的数量热力图）、`roughness`、`metalness`、`occlusion`（材质的遮蔽贴图）、`opacity`（基色 alpha）。第一个渲染器还把它登记成参数 `render.debug`：`nova ctl set render.debug=normal`，`render.debug=off` 关闭（其余 `render.*` 参数见 [ctl.md](ctl.md)）。去噪前后对比、路径追踪样本数没有做成视图（需要新 pass 或改降噪流程）；路径追踪的累积帧数可读 `renderer.ptSamples`。 |

**一帧里的位置**：cull → visibility → ao（含 Hi-Z）→ gi（探针追踪与混合）→ resolve（材质、光照、光追阴影与反射、贴花）→ forward（折射在这里拷贝不透明场景；有混合物体且雾/空气透视开着时，效果栈里到雾为止的部分在画混合物体之前提前运行，见 atmosphere.md）→ 效果栈（剩余部分）→ TAA/超分 → exposure → post → tonemap。

**resolve 的编译期变体**（`renderer.ts resolvePipelineFor`）：resolve 是帧里最重的 pass 之一，GPU 按核里最大的路径分配寄存器，所以它按渲染模式（`NOVA_RASTER` / `NOVA_NO_PT` / pt）和场景内容（`NOVA_NO_HAIR`、`NOVA_NO_EYE`、`NOVA_NO_SKIN`、`NOVA_NO_VT`、`NOVA_NO_VG`、`NOVA_NO_DECAL`、`NOVA_NO_SSR`、`NOVA_NO_GLASS`、`NOVA_NO_CHAIN_OFF`、`NOVA_NO_LOCAL_SHADOW`、`NOVA_NO_CAUSTIC`）编译成不同变体：没用到的特性对该场景零成本。着色器里这些开关是 `isHairModel()`、`vtIsVirtual()`、`causticMapOn()` 等函数，宏定义时恒为假。特性在场景里出现过一次变体就保持（粘性），第一次出现时重编一次；打包版要求记录运行覆盖到会用到的组合。数字和原因见 [known-gaps.md](../known-gaps.md)“性能回退与修复”。

**EnvData**（`envlight.slang`，112 字节，resolve 和 forward 都读；字段顺序以 `envlight.slang` 为准）：槽 14 DDGI 数据、15 线性深度、16 贴花缓冲、17 折射表、18 SSR 表、19 虚拟几何表、20 混合模式目标表、24 雾/空气透视表（`haze`，混合物体的前向着色用，没有时为 0xffffffff）。resolve 的参数块已满（128 字节），新增的缓冲都经 EnvData 的下标传递。

**已知限制**：贴花和折射只在光栅模式；参考追踪器没有贴花、折射和蒙皮网格；DDGI 在比最粗级探针间距还窄的峡谷里会漏光（B2 机位 c 的主要误差来源）；光追阴影不看 `castShadow = false` 的网格，但 DDGI 和参考追踪器看所有网格；你自己设 `traced = false` 的网格只在太阳阴影里出现（补充阴影图），不在局部灯阴影、反射、GI 里，也不在 `mode=pt` 的二次顶点上；`Vegetation` 的植物例外，它们经光追代理出现在所有这些里（ADR 0031；代理不随风摆动、只有最近的 `rayBudget` 棵）。

## 虚拟化几何（P8，ADR 0011）

虚拟网格（`VirtualMesh`）和普通网格画进同一张可见度缓冲（`rg32uint`，x 最高位为 1 表示虚拟几何），解算 pass 读回三角形，所以光照、后处理、DLSS 与普通网格一致；完整设计见 [vgeo.md](vgeo.md)。一帧里的位置：普通 cull/visibility 之后，簇遍历 + 两遍遮挡 + mesh shader 光栅写进同一张可见度和深度缓冲，随后 resolve。`EnvData` 槽 19 是虚拟几何表（簇、页表、页池、可见表、实例）。已知限制：虚拟网格不进光追阴影/反射/DDGI。

## 混合光追（P9，ADR 0012）

`mode=hybrid`：光栅的可见度缓冲（visibility buffer）负责可见性，光线追踪负责光照，降噪后再合成。一帧里的位置：cull → visibility → restir（光源网格 + 两遍重采样）→ ao/gi 更新 → resolve（混合分支）→ 降噪 → 合成 → forward → …

| 部分 | 文件 | 做什么 |
|---|---|---|
| 信号与表 | `hybrid.slang`、`hybrid.ts` | resolve 写出 5 张图：漫反射信号、镜面信号（YCoCg，归一化命中距离）、法线+粗糙度、viewZ、漫反射/镜面因子（反照率与菲涅尔近似）、自发光；贴图都经一张堆索引表（`EnvData.hybrid`，槽 20）传递，槽位见 `hybrid.slang`。信号乘了曝光。 |
| 光追光照 | `resolve.slang`、`rtreflect.slang` | 太阳/局部灯阴影射线；GGX 可见法线采样的反射（粗糙度 < 1.01，命中点用直接光 + 缓存，光滑命中点继续成镜面链）；`traceDiffuseGi` 一条余弦射线（半径 `aoRadius`）得到一次反弹，替换 DDGI 的漫反射辐照；RTAO 是同一条射线只取遮挡。 |
| ReSTIR DI | `restir.ts`、`restirdata.slang`、`restir_grid/a/b.slang` | 光源 = `LightCloud` 的点灯 + 自发光网格的三角形。相机居中的 64×32×64 格网（格 4 m，每格最多 96 盏灯）由原子操作填充；pass A：格内均匀抽候选、1 条阴影射线、与上一帧的 reservoir 做时间复用（解析运动矢量）；pass B：3 个空间邻居、最终阴影射线、着色成漫反射/镜面两张光照图。自己写而不是 RTXDI：格网把 10 万盏近程灯的候选成本限制在每格数十盏。 |
| NRD | `nrd.cpp`、`nrd.h`、`hybrid.ts` | REBLUR_DIFFUSE_SPECULAR，DXIL 静态库经 NVRHI 运行（没有 NRI）；`nativePass "nrd.denoise"` 73 个值（尺寸、帧号、重置、抖动、W2V/V2C 矩阵及上一帧）。viewZ 向前为负，天空 1e30。 |
| DLSS 光线重建 | `streamline.cpp`、`upscaling.cpp` | 把带噪的合成结果加引导（漫反射/镜面反照率、法线+粗糙度）交给 DLSS RR，跳过 NRD 与合成；需窗口 + DLSS，显式选择 `denoiser=rr`。 |
| 加速结构 | `accel.ts`、`gpu.ts` | TLAS `allowUpdate`；实例布局不变时原地更新；形变（蒙皮/变形）网格的 BLAS 允许更新、每帧 refit；新网格才建 BLAS。没有 BLAS 压缩（nvrhi 的压缩依赖 RTXMU）。 |

**bindless UAV 规则**：只通过堆索引使用的资源要有一次"touch"派发（`touch.slang` 管 SRV 状态，`hybrid_touch.slang` 用具名 RW 参数管 UAV 状态），否则 GPU 层不知道它们被用到。

**已知限制**：NRD 路径没有 SIGMA，太阳阴影半影比 RR 路径软；光源网格由原子操作填充，列表顺序每次不同，所以混合模式的两次运行不逐像素一致（示例 32 的黄金图容差 0.09）；ReSTIR 只做直接光，间接光来自 DDGI + 一条漫反射射线；虚拟网格不进光追。

## 实时路径追踪（P10，ADR 0013）

`mode=pt` 在混合管线上换掉间接光：resolve pass 的标志位 128 让 `ptDiffuse`（余弦采样的一条路径）和 `ptSpecular`（GGX 可见法线采样的一条路径）代替混合模式的 `traceDiffuseGi` 和单次反射；路径顶点数由 EnvData 的 `ptBounces`（第 22 个字）传入。降噪、合成、DLSS 光线重建、ReSTIR DI 与混合模式完全相同（`hybridLike`）。

| 部分 | 文件 | 做什么 |
|---|---|---|
| 共用的路径代码 | `ptcore.slang` | `ptSampleBsdf`（瓣选择 + GGX VNDF/余弦混合采样 + 吞吐量更新）、`ptPath`（发射 + 每个顶点的 `directLight` + 反弹 + Russian roulette）、`ptDiffuse`/`ptSpecular`（实时用的入口）。`pathtrace.slang`（参考）和 `resolve.slang`（实时）都只调这里，不再有自己的采样代码。 |
| 静止累积 | `pt.ts`、`pt_accum.slang` | 视图键（相机视图/投影、灯、环境、场景版本、反弹数；去掉了抖动）不变时，resolve 写出的带噪帧加进 rgba32f 求和图（pass `ptaccum`，在降噪之前）；满 `accumulateAfter` 帧后 pass `ptshow` 把平均值写回 `hdr`（降噪被跳过，RR 路径仍走 upscale）。 |
| 虚拟网格代理 | `scene/virtualmesh.ts`、`api_vgeo.cpp` | `rayProxies(x, y, z)`（Q3，ADR 0031）：每个实例按视角大小（包围球半径 / 到相机的距离）选 `rayLodTriangles`（默认 2048 / 16384 / 131072 个三角形）里的一级，每级一个 `rayOnly` + `rayProxy` 的实例化网格（用容器烘焙时的程序化来源或原网格的 meshopt 简化生成，首次用到才建；实例按级压紧，实例集变了才重写矩阵）；一般 `rayOnly` 槽位不设光栅标志（虚拟完整源有单独的前向或投影角色，见 ADR 0130）（不进可见度缓冲、前向列表、阴影级联），但在 TLAS 里。参考模式用 `referenceMesh()`（完整三角形，不简化），也追踪 `traced = false` 的网格、不含 `rayProxy` 的替身。`rayProxy(maxTriangles)` 是旧的单级接口。对于封闭的不透明替身，`Mesh.rayCullBack` 为真（透射、透明、双面、裁切除外）：TLAS 实例不设 `TriangleCullDisable`，`traceClosest`/`occludedMask` 带 `RAY_FLAG_CULL_BACK_FACING_TRIANGLES`，起点在绘制表面、低于代理表面的射线从代理背面穿出去，不再被代理遮挡（否则光滑的 13 万面代理对真实表面产生满屏的自阴影麻点）。DXR 默认正面是顺时针，对应引擎的逆时针外向绕序；`TriangleFrontCounterclockwise` 实测更差。 |
| 植被光追代理 | `fx/vegetation.ts` | 每个物种每个近处部件一个、远处网格一个 `rayOnly` + `rayProxy` 的 `InstancedMesh`（几何：部件三角形 ≤ `rayTriangles`（1024，所有内置部件都在以下，所以内置物种的代理就是绘制用的几何）时就是 `near` 本身，否则 meshopt 简化，带贴图的部件用 `far`），只装最近的 `rayBudget`（1024）棵、`rayDistance`（默认 `lodDistance`，草 14 m）以内的植物，随栅格实例列表重填（每帧最多一个物种）；近处植物全被覆盖时 `shadowFromProxy` 为真，补充阴影图不再画它们。风不动代理。 |

**一帧里的位置**：… → resolve → ptaccum → hybrid（降噪）→ ptshow → sky → forward → …

**白炉测试**（`bench/scenes/furnace`）：均匀天空 L = 1 里的白色粗糙/光滑电介质与金属球，能量守恒时和背景一样亮；两种模式在四个球上都等于背景（206/206，容差 ±1）。**已知限制**：二次顶点对发光网格没有 NEE。路径在最大反弹处曾经直接截断（间接光偏暗），Q1 起终止在辐射缓存里（见下一节，ADR 0026）；`renderer.radianceCache.enabled = false` 回到截断。


## 辐射缓存（Q1，ADR 0026）

`renderer.radianceCache`（`lib/nova/render/radiance_cache.ts`，着色器 `rcache.slang`、`rcache_update.slang`、`rcache_resolve.slang`、`rcache_touch.slang`）：自己实现的 SHaRC 式世界空间哈希辐射缓存，`mode=pt` 与 `mode=hybrid` 共用，默认开（`render.radianceCache` 控制参数，nova.json `render.radianceCache`）。

- **存什么**：每个体素存"从表面上半球到达的辐射亮度"（余弦加权平均，即漫反射表面乘反照率的那个 E/π），不是出射辐射，所以同一个体素可以被任意反照率的表面使用。
- **键**：位置沿法线推半格后量化；格边长随到相机的距离变化（`cellSize` 0.2 m，距离 `lodDistance`（12 m）以内用最细格，再远每翻一倍距离格边翻一倍，使体素在屏幕上始终只有几个像素宽）；再加法线主轴桶（6 个，薄墙的两面不会共用体素，这是不漏光的原因）。键是 32 位校验值，索引是另一个哈希，开放寻址线性探测 8 格。
- **缓冲**（每项 40 字节，`capacity` 默认 2^20 项 = 40 MB，可调到 4M = 160 MB）：`keys`（uint）、`accum`（4 个 uint：每帧样本的定点 RGB 和与样本数，原子加）、`data`（float4：辐射 + 历史样本数）、`age`（最后更新帧）。着色器通过 EnvData 的 `rcache` 槽里的小表（三个缓冲的 UAV 序号、容量、格边、距离）访问，所以 resolve 的参数块不变。
- **一帧**（pass `rcache`，resolve 之前）：`rcache_update`：每 `stride`×`stride`（默认 4，最多 `maxPaths` = 65536 条，1440p 自动变大）个像素从相机追一条最多 `vertices`（4）个顶点的余弦路径，每个顶点（第一个除外）做直接光（下一事件估计），回溯时前一个顶点体素的样本 = 下一个顶点的 自发光 + 直接光 + 反照率 × 再下一个的样本；最后一个顶点读缓存自己（所以反弹数随时间无限增长），路径逃逸时读天空。`rcache_resolve`：每个体素把本帧样本并入历史（历史上限 `history` = 256 个样本），清零累加器，`staleFrames`（120）帧没更新的体素驱逐。读 `data` 的 pass 之前有一个 UAV 栅栏（`rcache_touch`）。
- **路径追踪**（`ptcore.slang`）：路径在最大反弹处不再截断，而是 `radiance += 吞吐量 × 漫反射反照率 × 缓存值`（`IRcQuery` 泛型，参考路径追踪器传 `NoCache`，仍然追 8 次反弹）。静止累积在缓存预热（`warmup` = 12 帧）后才开始求和。
- **混合**（`rtshade.slang` 的 `hitRadianceRc`，`resolve.slang`）：漫反射 GI 射线和反射射线的命中点用"自发光 + 直接光 + 缓存的间接光"着色，缓存没有该体素时才回退到 DDGI 探针；距离相机 ≥ `lodDistance / 2` 的表面（体素只有几个像素）直接读第一个表面的缓存值，不再追 GI 射线（没有射线噪声）；射线追踪 GI 带缓存时不再乘屏幕空间 AO（间接光已经带遮挡，再乘一次是重复）。
- **限制**：缓存只存漫反射；金属（漫反射反照率 ≈ 0）在路径末端没有间接光（与以前截断时相同）；视野外的体素 `staleFrames` 帧后被驱逐，转回去需要几帧重建（未命中时 PT 退回 0，混合退回 DDGI）；场景变化靠历史上限衰减（约 `history` 个样本），没有主动失效；相机移动时到相机距离的分级变化会让分级边界上的体素重新建立。

### 镜面链（Q8，ADR 0030）

- **反射射线是一条链**（`rtreflect.slang::traceSpecularChain`，混合和带光追反射的光栅共用）：命中点用自发光 + 直接光 + 缓存的漫反射间接光着色（`rtshade.slang::hitRadianceRcBsdf`，缓存读取在表面内抖动半格，`rcLookupSmooth`，块变噪声由降噪平均）；命中点光滑（`roughness ≤ 0.5`）且预算（`renderer.reflectionBounces`，默认 8，`EnvData.reflectBounces`，0 = 旧行为）允许时，射线沿命中点镜面瓣的一个 GGX 可见法线样本继续，吞吐量乘镜面方向反照率。粗糙命中点和最后一段回落到缓存（`specAlbedo × 缓存 × 遮挡`），终止在镜面/金属上时取天空镜面辐射。
- **重要性门限**：`reflectionImportance`（接收像素的菲涅尔反射率）× 吞吐量 < 0.1 时不再继续：电介质地板不为镜子的反射付费。光滑镜面命中点（`roughness ≤ 0.15`、金属样）只加自发光，不做阴影射线。玻璃命中点按 `ptSampleDielectric` 在界面反射/折射继续（带吸收，界面不收集光）。降噪的命中距离是有限线段的总长。
- **穿过金属**（`specchain.slang`：`bsdfIsMetalLike`、`sampleSpecularDirection`）：漫反射 GI 射线命中金属时沿它的镜面瓣继续一条链（≤ 2 段）；辐射缓存的路径遇到金属顶点不插入体素，经镜面瓣通过，回溯用镜面方向反照率，所以缓存里含经金属弹来的光。
- **pt 与参考**（`ptcore.slang::ptPathEx`）：在光滑表面（alpha ≤ 0.04）的镜面方向反射、玻璃界面事件不消耗 `maxBounces`（每条路径最多 `3 × maxBounces` 个免费步）；预算末端遇到光滑表面多采样一次，镜面继续则免费，否则照旧终止在缓存（`ptCacheTail`）。参考 maxBounces 8 与 30 逐位相同。
- **度量**：`bench/scenes/q-mirror`（corridor、chrome、glass、gallery，以及 Q11 的 caustic-chrome、caustic-mirror、caustic-glass、caustic-pool），`quality_suite.py --scene mirror`；结果与 1440p GPU 开销见 ADR 0030，焦散见下一节与 ADR 0033。

### 焦散（Q11，ADR 0033）

`renderer.caustics`（`lib/nova/render/caustics.ts`，着色器 `caustic.slang`、`caustic_photons.slang`、`caustic_resolve.slang`、`caustic_touch.slang`）：太阳和点光/聚光经镜子、铬球、抛光金属（`metalness > 0.5`、`roughness ≤ 0.15`）、玻璃与水面网格（`transmission > 0.5`）聚到漫反射表面的光，阴影射线找不到，用**光子图**画。`mode=hybrid`、带光追的光栅、`pt`、`reference` 共用，**场景里有投射体才启用**（没有则没有缓冲、没有 pass、`EnvData.caustic` 无效，着色器分支不走；空闲 120 帧后释放缓冲），`renderer.caustics.enabled`（默认 true；ctl `render.caustics`）。

- **发射与光子链**：pass `caustics`（`lightcull` 之后）：每帧 `photons`（131072）个光子，从发射平面上每个投射体包围盒的投影矩形（太阳）或指向投射体包围球的锥（局部灯，最多 8 盏 × 24 个）出发，沿镜面反射/折射链（`sampleSpecularDirection`、`ptSampleDielectric`，带吸收，最多 10 步）飞行，落到第一个非投射体表面时沉积通量（只有发生过镜面事件才沉积）。
- **图**：世界空间哈希体素（位置 + 法线主轴桶，格边 `cellSize` 0.03 m，`lodDistance` 8 m 以外随距离翻倍；键与辐照度同在一个 16 字节记录里；一个块掩码让离焦散远的查询不碰体素表），每体素存辐照度（lux），`caustic_resolve` 每帧并入 `history`（32）帧的历史平均，`staleFrames`（60）驱逐。
- **读**：混合/光栅的第一表面双线性（加到发光项，不进降噪，所以清晰）；`rtscene.slang::directLightEx` 里把图当作多一项直接光，GI 命中点、反射/折射链命中点、辐射缓存更新用随机放置的单个体素（期望等于双线性）。开了图时投射体顶点不再做太阳/灯的 NEE（`casterLight` 例外：相机直接看到的光斑），避免重复计数；图关掉（`-nocaustic`）时 pt/参考靠暴力：折射后逃逸进太阳盘计入（`ptcore.slang::sunByHit`）。
- **参考**：`render.mode=reference` 用同一张图，更密（`referencePhotons` 4194304 × 重置后连发 `referenceBurst` 16 次，格边 0.015 m，历史不按实时帧数清退，格子平均的年龄计数上限 65535）；独立验证（解析平面镜、暴力路径追踪对照）见 ADR 0033。
- **限制**：只有太阳和点光/聚光发光子；FFT 海洋（`Ocean` 后效）不在 TLAS 里，没有覆盖（水用折射网格）；有投射体的场景 GPU +0.5 到 +2.1 ms @1440p（铬球加漫反射地板和全屏折射水池 > +1.0）；上述成本为历史测量；v3.19.1 起灯、投射体和活动估计器变更会清图，不再按旧历史续算。光子与表均按二维行展开，具体条件见 [ADR 0134](../decisions/0134-caustic-and-march-history.md)。


## 无上限的带阴影灯与不进降噪的直接光（Q7，ADR 0028）

光追阴影（光栅 + 光追阴影、混合、路径追踪的第一个表面）不再只给前 8 盏灯。`lightshadow.slang` + `rtreflect.slang::traceLocalShadows`：

- **每像素射线预算**（`kLocalShadowRays` = 4）：像素的簇列表（`lights.ts` 的分簇；聚光灯现在按锥体分簇，`lightcull.slang` 用簇包围球对锥体做保守测试，结果与逐灯循环相同）里 `castShadow` 的灯按"未遮挡贡献"（亮度 × 衰减 × 锥体 × `N·L`）加权，最重的 32 盏作候选。够得着的灯 ≤ 4 盏：全部追踪（精确）。更多：权重占总权重 ≥ 1/4 的灯（至多 2 盏）每帧追踪；其余预算按权重做分层抽样（每次一条射线，射向发光体的随机点，半影来自灯的大小），抽中的灯的可见度乘 `W/(R·w)`（W 池权重，R 抽样数，w 该灯权重），没抽中的灯为 0——对被遮挡贡献之和的无偏估计，噪声交给降噪和累积。
- **着色**：`LocalShadowSet`（4 个槽：灯编号与系数）代替原来的 `float4 ×2`；resolve 和 forward 的灯循环用 `localShadowFactor`。前向 pass、无光追时没有槽，灯不被遮挡（**无光追的光栅没有局部灯阴影**：回退只有太阳的 CSM，没有点光/聚光阴影图，是文档化的限制）。
- **参考与路径追踪的二次顶点**：`directLight` 在灯数 > 8 时从 8 个均匀候选里按重要性（同一个权重函数）重采样选一盏（原来是均匀选一盏），参考追踪器共用这份代码。
- **精确的直接光不进降噪**（混合模式）：追踪的太阳（圆盘只有 0.5°，可见度几乎二值）、每帧都追踪的小灯（半径 ≤ 0.25 m 的点/聚光灯）和不投影的小灯，其贡献加进"不降噪"的自发光通道（`HybridShading.emission`），不再混进 NRD 的漫反射/镜面信号：阴影边缘和聚光灯边缘保持锐利，由 TAA/DLSS 抗锯齿；随机抽样的灯和面光源、`LightCloud`、间接光仍然降噪。窗口下 DLSS-RR 路径本来就是把整个带噪 HDR 送去重建，总量相同。

## ReSTIR GI（Q2，ADR 0028）

`renderer.restirGi`（`lib/nova/render/restirgi.ts`，`restirgi.slang`、`restirgi_temporal.slang`、`restirgi_spatial.slang`、`restirgi_touch.slang`）：混合与路径追踪里每像素那一条余弦反弹的空间时间复用（Ouyang 等 2021）。

- **样本**：resolve 写出初始水库（M = 1）：命中点 xs、命中点法线、到达的辐射 L（混合：命中点着色 = 自发光 + 直接光 + 辐射缓存；pt：整条路径的辐射，即第一个顶点之后的尾巴当成一个整体，相当于 ReSTIR PT 的第一顶点复用），贡献权重 W = π/cosθ。天空样本存方向，J = 1。
- **时间复用**（`restirgi_temporal`）：运动矢量找到上一帧同一表面点，位置与法线一致才接受；复用的样本要从该点用一条射线验证可见；无偏归一化 `W = Σ M_i p̂(y_i) W_i / (p̂(y) Z)`，`M` 上限 `historyCap`（12）。
- **空间复用**（`restirgi_spatial`）：`spatialNeighbors`（默认 5）个邻居（半径 `spatialRadius` = 20 像素，法线与深度相近）；每个候选样本在本像素重新求目标函数 `p̂ = lum(L)·cosθ`，乘雅可比 `|J| = (cosφ_to/d_to²)/(cosφ_from/d_from²)`（超出 0.1–10 的丢弃），并用一条射线验证可见；选中样本对其他候选的可见度进入归一化 `Z`（每个邻居一条射线），所以估计无偏。结果与初始估计的差乘漫反射系数（反照率 × 遮挡 × 曝光）加到 HDR 和漫反射信号上，击中距离也换成所选样本的。历史是时间复用之后（空间复用之前）的水库。
- **缓冲**：水库与接收点各两份（乒乓），共 128 字节/像素（720p 118 MB，只在启用时分配）。表槽 13、14（`hybrid.slang`）。
- **默认：全部关**（ctl `render.restirGi` 开 pt，`restirGi.hybrid` / `render.restirGiHybrid` 再开混合；nova.json `render.restirGi`）。度量（ADR 0028）：Q-GI pt 均值 0.041 → 0.0312（−24%，更稳，+1.3 ms），但 B2 城市 pt 相机 0.043/0.041/0.058 → 0.058/0.055/0.071（+35%，退化，空间复用在城市尺度有害，原因未找到）；混合里没有收益（误差是偏差：间接光受光区约偏暗 15–20%，重采样修不了）。所以不默认开。

## 皮肤次表面、眼睛与头发（Q4、Q5，ADR 0029）

- **屏幕空间次表面**（`renderer.subsurface`，`lib/nova/render/sss.ts` + `sss.slang`，光栅与混合）：resolve 对 `SkinMaterial` 的像素（着色模型 1 且 `subsurfaceWeight > 0`）把漫反射辐照度（光栅：`diffuse × 光照`；混合：不乘反照率的漫反射信号）写进 `sss0`（rgb + 视距）、反照率和平均自由程写进 `sss1`，这些像素的主图只写镜面和自发光。`sss.slang` 四个入口：`clear`、`start`（5 个高斯层级的起点：δ + 4 个高斯，权重 0.021/0.158/0.168/0.342/0.305 是对 Burley/Christensen 归一化扩散剖面的最小二乘拟合）、`blur`（水平/垂直两遍可分离模糊，层级链式：σ 取 0/0.25/0.625/1.5625/3.90625，深度双边拒绝，宽度 = `scale·ℓ/s(A)`，ℓ = 平均自由程，换算成像素用 `sssFocal/视距`）、`merge`（光栅：加 `反照率 × 模糊辐照度` 进 HDR；混合：以 YCoCg 加进漫反射信号再降噪，DLSS-RR 也适用）。`modelParams.z = 1` 标记由它接管的像素：BSDF 里的包裹漫反射（`sssWrap`）对这些像素关掉。resolve 参数块已满 128 字节，两个目标的 UAV 编号放在 `EnvData` 的 `sss0/sss1`（`ENV_DATA_BYTES` 128）。路径追踪与参考保持随机游走体积次表面，不走这条路径。`scale` 默认 1：对参考的 FLIP 在 0.5 到 2 之间是平的（ADR 0029）。
- **眼睛**（着色模型 3，`EyeMaterial`）：`matfx.slang::matEyeUv` 把视线按角膜（折射率 1.376，曲率半径 0.62 倍眼球）折射后读虹膜，所以看到的虹膜有视差；`pbr.slang::eyeCausticGain` 是角膜把光聚在虹膜上的新月形焦散（点光的焦散路径追踪采样不到：玻璃挡住阴影射线，所以四种模式——含参考——都按同一个解析函数乘增益）；湿润：清漆（粗糙度 0.02）+ `createTearMeniscus` 沿眼睑的泪液弯月面网格。
- **头发**（着色模型 2，`HairMaterial`/`Hair`）：`pbr.slang` 的 `hairSetup/hairEval/evalHairLobes` 是 Chiang 等 2016（pbrt-v4 `HairBxDF`）的纤维 BSDF：R、TT、TRT 三瓣 + 残余瓣，纵向 Bessel I0、方位修剪逻辑分布、角质层倾角 α/2α/4α，吸收系数由颜色反推。**无余弦**：辐射度 = f·E。发丝是 3 面棱柱，阴影和路径射线要从圆柱外起步（`hairRayOrigin`，推出 2r；半径存在顶点 uv1.x）。路径追踪与参考共用 `ptcore.slang::hairSampleLobe`（返回 f/pdf）；光栅与混合用解析瓣 + 多重散射近似（`hairMs` = 0.6：Kajiya-Kay 式漫反射项，颜色取基色的平方根（多重散射把发色变浅）；`lighting.slang::hairEnvironment` 用发丝 BSDF 对环境光在围绕发丝的圆锥上积分，门限 0.35 代表头皮和后面发丝的遮挡）。`mode=pt` 里发丝的第一个顶点不走解析项，而是 `ptcore.slang::ptHairSample` 按发丝 BSDF 采样并继续追踪（`hairMs` 关掉），与参考的第一个顶点同一个模型；hybrid 在第二轮试过同样的做法，NRD 会抹掉发丝细节，反而更差；第四轮补上了缺的专用时间累积：raster 与 hybrid 的发丝像素（`renderer.hairTracing`，`lib/nova/render/hairtrace.ts`）在 resolve 里按 `ptHairSample` 追踪（至少 8 反弹），用运动向量重投影上一帧的累积值（历史贴图 2 倍宽、左右两半逐帧交换，`EnvData.hairHistory`，视距不符则重置），按 1/n 平均后直接写进 emission（hybrid）或 HDR（raster），不经降噪器；`hairTracing.skin` 对皮肤与眼睛做同样的事（`ptPath` 相机路径，含随机游走次表面，不走屏幕空间 SSS）。编译期变体 `NOVA_HAIR_TRACE` / `NOVA_SKIN_TRACE` / `NOVA_TRACE_ACCUM`，没有头发/皮肤的场景零成本；解析项（`hairEnvironment`、`hairMs`）保留给 `enabled = false` 和无光追的机器。发丝自阴影由太阳/局部灯阴影射线给出：`Hair` 的网格 `receiveShadow` 必须为 true（默认已设）。

## 虚拟纹理与位移（Q9，ADR 0032）

软件虚拟纹理（`render/vtex.ts`，`lib/shaders/nova/vtex.slang`，`vt_feedback.slang`，`vt_compact.slang`）：材质槽 0–4 的纹理字 `0xC0000000 | id` 表示虚拟纹理，`sampler[slot]` 是该系统页表的堆索引；`surface.slang::sampleSlot`、`forward.slang::sampleSlotPs`、`rtscene.slang::sampleSlot0` 各有一个分支。每帧渲染图里 `vtfeedback`（可见度缓冲之后）和 `vtstream` 两个节点对 `VirtualTextureSystem.all`（`shared` BC7、`normals` BC5、`generated` RGBA8）逐个执行；法线 BC5 只存 RG，着色器用 `kMatNormalRG` 重建 z。`Terrain({ virtualTexture: true })` 的页由 `terrain_vt.slang` 现算（`fx/terrainvt.ts`）。位移在 TS 里烘焙（`scene/displace.ts`），进虚拟几何的簇层级，渲染路径上没有改动。全部选用：没有虚拟纹理的场景不创建系统，不跑这两个节点的工作。设计与限制见 `docs/architecture/vtex.md`。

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

**分簇灯光**（`lights.ts`、`lightcull.slang`、`lightgrid.slang`、`lighting.slang`）：光栅和混合模式里 resolve 与 forward 的局部灯循环原来对每个像素遍历全部灯。现在 `lightcull` pass 把视锥切成 32 像素的屏幕块 × 32 个指数深度片（近平面到 `max(64×near, min(far, 250))` m，最后一片到无穷），每个簇按灯的编号升序列出射程够得着它的灯（无射程的方向光/矩形光/`range=0` 的灯进每个簇）；像素按自己的簇读列表，丢掉的灯贡献恰好为零，所以**结果与逐灯循环逐位相同**（B9 场景关闭/开启的 FLIP 均值 0.0、最大 0.0；示例 13、05、14、09、30、32 强制分簇后黄金图 FLIP 不变）。设置：`renderer.lightCulling = "auto" | "clustered" | "off"`（参数 `render.lightCulling`，nova.json `render.lightCulling`），`auto` 在灯数 ≥ `lightCullingMinLights`（16）时开启；正交相机或超过 16384 盏灯用普通循环。列表放不下的簇（容量约 `簇数×24` 条，至少 26 万条）标记为“用全部灯”，仍然正确只是慢。资源经 `EnvData.lightGrid`（槽 25）传递。**测量（RTX 5070 Ti Laptop，2560x1440，`bench/scenes/b9-clustered-lights`，4 m 射程的点灯）**：500 灯 GPU 32.7 → 6.9 ms，1500 灯 82.0 → 8.1 ms（resolve 79.1 → 4.9，lightcull 0.24），2000 灯 116.2 → 8.5 ms（lightcull 0.34）。光追阴影的局部灯不再有 8 盏上限（见阴影一行与「无上限的带阴影灯」）；**聚光灯按锥体分簇**（`lightcull` 用簇包围球对灯的锥体做保守测试，结果仍与逐灯循环相同）；雾注入、ReSTIR、光追命中点的着色仍遍历全部灯（命中点的直接光 `directLight` 在灯数 > 8 时用 8 个均匀候选的重采样重要性抽样选一盏，参考追踪器共用同一份代码）。

**前向物体的运动向量**：`forward.slang` 的 `forwardPixel` 在 `kMotionFlag` 下只输出运动（uv 单位）和权重；渲染器在颜色绘制之后，按同样的顺序用 rg16float 的运动目标（alpha 混合，深度只测不写）再画一遍。权重 = `smoothstep(0.4, 0.6, 不透明度 × (1 − transmission))`：表面占像素亮度超过一半的地方接管运动向量，否则保留背后不透明物体的（混合两个向量对两边都不对，取占优者再让 TAA/DLSS 夹取）。`SlangMaterial` 不用改写，因为同一个 `psMain` 在另一条管线里换了输出。折射玻璃（transmission 1）不写运动，保留背景的。**验证**：TAA 下移动的半透明板，运动缓冲只在板的范围内非零（703..937 × 255..467，约 5 万像素），画面条纹清晰；DLSS 下没有在窗口里验证。Streamline 2.14.16 的 `sl_core_types.h` 有 `kBufferTypeTransparencyHint`、`kBufferTypeBiasCurrentColorHint` 等标记，但 `sl_dlss.h` 没有说明超分是否使用，当前 `streamline.cpp` 也不传，所以没有走提示路线（与 ADR 0021 一致）。

**v3.1 更新**（[ADR 0099](../decisions/0099-project-ray-surfaces.md)）：`SlangMaterial.raySurface` 可在 `shadeAt` 直接执行项目模块。可玩主表面仍是前向，reference 主射线和实际的次级命中则可自定义标准不透明表面。没有把像素程序转换为射线程序。见[输入和边界](../howto/material-support.md)。

**v2.11 更新**（[ADR 0095](../decisions/0095-material-inputs-and-graphics-variants.md)）：图形管线和 SlangMaterial 可在同一文件上显式声明不同编译宏，项目变体不被注入内置材质宏。仍为前向入口，不能推断 reference 已实现自定义 BSDF。内置 `MaterialData` 仍为 128 个 32 位字。原填充字 18 用作法线 Y，19 为不同金属度贴图的描述视图；只指定金属度时保留原槽但不采绿色。项目自写着色器可按[操作文档](../howto/material-support.md)使用相同编译变体。以下历史取舍不作为当前路线对扩展的禁止。

**自定义 `SlangMaterial` 为什么仍只走前向遍（没有做）**：可见性缓冲路径里材质由 `resolve.slang` 里写死的 `evalSurface`/`StandardMaterial` 数据驱动（读 `MaterialData` 和 10 个贴图槽，没有每材质的着色器入口）。让用户着色器进来需要：每个自定义材质一个 resolve 变体（按材质分桶的间接派发或把 `IMaterial.evaluate` 编进 resolve 的一个大 switch）、材质输入要从重心坐标重建（用户的 `evaluate` 现在拿插值后的顶点数据和屏幕导数）、混合/PT 模式的 G-buffer 与光追命中点着色也要认识它（路径追踪和参考追踪器用 `rtscene.slang` 自己的材质读取）。收益只有不透明自定义材质少一次前向绘制，而这类材质常有程序化动画（`i.time`、顶点相关的 alpha），本来就不能进光追。改动面大、风险高、收益小，所以不做。

GPU 计时的标识、可用状态与区间范围见 [查询 GPU 计时](../howto/gpu-timing.md)。

### 透射材质的色散

`MeshPhysicalMaterial` 在 `transmission > 0`、`ior > 1` 和 `dispersion > 0` 时选择 `NOVA_REFERENCE_DISPERSION`，每个 reference 相机样本追三条完整路径，分别取 R、G、B。可玩模式仍使用一个折射率。改变材质后设置 `material.needsUpdate = true`。见 [ADR 0103](../decisions/0103-reference-dispersion.md)。

### 独立清漆法线

`MeshPhysicalMaterial.clearcoatNormalMap` 使用独立的线性切线空间贴图。`clearcoatNormalScale` 缩放 XY 分量，默认 1。贴图为 null 时沿用底层着色法线；有图但强度为零时沿用未扰动法线。修改后设置 `material.needsUpdate = true`。glTF 烘焙保留该槽的独立 UV 变换和强度；旧包需重新打包。自定义管线读内置材质记录时使用 `BUILTIN_MATERIAL_DEFINES`。见 [ADR 0104](../decisions/0104-coat-normal.md)。

### reference 的有限光源

`PointLight`、`SpotLight` 的强度为 cd，`radius` 为米。零半径是理想点，正半径的直接光按向外发光的球面求积。矩形灯按发光面取样。偏移只服务于遮挡；吸收和雾按真实线段积分。射程窗与点/聚光配光仍按中心计算，解析灯并非相机可见几何体。见 [ADR 0106](../decisions/0106-finite-light-segments.md)。
