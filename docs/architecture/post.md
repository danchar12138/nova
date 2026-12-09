# post：后处理栈（lib/nova/render/post.ts、lib/nova/render/post/*）

后处理效果是互相独立的 pass 对象（`PostEffect` 子类），按顺序放在渲染器的两个栈里，全部只用公共 API 写成（示例 16 是用户自己的 pass，示例 25 开启所有内置效果）。

## 色调映射

`renderer.toneMapping`（Three.js 常量，数值与 Three.js 一致）：**`ACES2ToneMapping`**（nova 自己的常量 8，**默认**，ADR 0034）、`ACESFilmicToneMapping`（Hill 拟合，老的默认）、`AgXToneMapping`、`NeutralToneMapping`（Khronos PBR Neutral）、`LinearToneMapping` / `NoToneMapping`（不做色调映射：SDR 截断，HDR 原样输出场景色）。也可以在 nova.json 写 `"render": { "toneMapping": "aces" }`（`aces`、`aces2`、`agx`、`neutral`、`linear`、`none`），运行中 `nova ctl set render.toneMapping=aces`，命令行 `tonemap=agx`（只覆盖这一次运行，工具用）。

**为什么默认是 ACES 2.0（ADR 0034，数据在 `bench/tonemap/`）**：对比 ACES（Hill）/ ACES 2.0 / AgX / Khronos Neutral，度量是色相偏移（OKLab）、过曝区细节、中灰与肤色的 ΔE00（`tools/nova_tools/tonemap_suite.py`；不用 FLIP 对参考，因为参考也要过同一个色调映射）。合成刺激上：高饱和高亮的色相偏移均值 ACES 2.0 2.2°、Neutral 3.0°、AgX 11.3°、Hill 12.8°（Hill 把亮红偏向橙黄、亮蓝偏向紫青，最大 62°）；中性高亮渐变 Hill 在 4.35 档（约 20 倍漫反射白）处削平，AgX 4.0 档，Neutral 3.8 档，ACES 2.0 在 6 档内不削平（且每档码值数最多）；把中灰曝光对齐后的肤色 ΔE00 和色相偏移 ACES 2.0 4.1 / 0.2°，Hill 4.7 / 5.5°。代价：2560x1440 约 +0.3 ms；漫反射白 1.0 显示线性 0.46（Hill 0.62），要同样亮度就加曝光。

**ACES 2.0 输出变换**（`tonemap.slang` 的 `aces2`，模式 4）：Hellwig 2022 JMh 外观模型（ACES 观看条件 L_A = 100、Y_b = 20、dim 周边）→ 在明度 J 上做 Daniele 色调曲线（参数同官方：g 1.15、c_d 10.013、t_1 0.04；中灰 0.18 映射到 0.10，即 10 尼特）→ 色度压缩（toe 函数、按色相的归一化、reach 色域上限）→ 对 Rec.709 的色域压缩（双曲线滚降，边界用二分法求）→ sRGB。特点：色相保持，中性灰逐位保持中性，高亮度的饱和色朝白色去饱和（不像 Hill 拟合那样偏色），曲线单调。输入是曝光后的线性 Rec.709（1.0 = 漫反射白），输出 0..1。**没有大 LUT**：只有一个 72 项的 reach 表和几个 3x3 矩阵，都在着色器里；`tools/aces2_reference.py` 是同一算法的 numpy 参考（`--tables` 打印着色器常量），`tonemap_suite.py --card` 把四个算子的 numpy 版与 GPU 在 96 个色块上比，最大差 0.3/255。偏离官方：没有读到官方 CTL（离线），是按公开的结构和常数重写的；输入输出都是 Rec.709（没有 AP0/AP1 一步，白点 D65）；色域边界用二分法代替尖点表；SDR 的曲线只有 100 尼特一档（HDR 见下）。

## HDR 输出（scRGB / HDR10 PQ，ADR 0034）

`hdr=on`（scRGB）或 `hdr=pq`（HDR10）或 `hdr=auto` 且显示器是 HDR10（走 scRGB）。nova.json：`"render": { "hdr": "pq", "paperWhiteNits": 203, "peakNits": 1000 }`（`peakNits` 也可以是 `"auto"`：显示器报告的峰值亮度，没有就 1000）；运行时 `renderer.paperWhiteNits` / `renderer.peakNits`、`nova ctl set render.paperWhiteNits=250`、命令行 `paper-white=`、`peak-nits=`。SDR 的 PNG 总是同时写出。

- **输出格式**：`scrgb` 是 RGBA16F 交换链，线性 Rec.709、1.0 = 80 尼特，由系统合成成显示器的信号；`pq` 是 R10G10B10A2 交换链 + `G2084_P2020` 色彩空间：着色器直接写 ST.2084 码值（Rec.2020 原色，全范围），10 位量化前加 ±0.5/1023 的抖动。两者共用同一条曲线；`lib/shaders/nova/hdr.slang`（`pqEncode`/`pqDecode`/`rec709ToRec2020`）与 `lib/nova/render/hdr.ts` 是同一份公式的两个实现。
- **色调曲线不是“SDR 曲线乘峰值”**：显示器的白（1.0）就是纸白（`paperWhiteNits`，默认 203，BT.2408）。场景亮度 0.5（中灰上约 1.5 档）以下完全是 SDR 算子的画面（肤色、中灰、漫反射白的外观与 SDR 一致，同样的曝光得到同样的画面）；之上是一条指数肩部，起点的值和斜率都接 SDR 曲线，渐近线是 `peakNits / paperWhiteNits`（默认 4.93，即 1000 尼特）：高亮用上显示器的范围、不超过它、严格单调、梯度不为零。颜色取 SDR 算子的结果（保持它的色相和高亮去饱和），按两条曲线在像素亮度处的比值放大，最后整体缩放使任何通道不超过峰值。`NoToneMapping`/`Linear` 在 HDR 下原样输出场景色（乘纸白），用于抓取场景线性值。
- **曝光适配**：曝光（`toneMappingExposure`、物理相机、自动曝光）在色调映射之前、按场景线性值施加，对 SDR 和 HDR 完全一样；自动曝光仍把 0.18 的键值定在中灰，所以 SDR 与 HDR 的画面在膝点以下一致，纸白和峰值只改变绝对亮度（0.18 在 203 尼特纸白下约 20 尼特）和高光的余量，不需要为 HDR 重调曝光。
- **UI**：UI 层（`renderer.ui`）的 sRGB 颜色在线性光里与场景混合，UI 的白 = 纸白（scRGB：`paperWhiteNits / 80`；PQ：先把场景的码值解成尼特再混合，再编码）。
- **截图与录像**：`scrgb` 写 EXR（半精度，scRGB 值，`nova ctl screenshot hdr=true` 的 `exr`）；`pq` 写 `<名>.pq.png`：16 位 RGB PNG，10 位码值按位复制扩成 16 位，带 `cICP` 块（BT.2020、PQ、全范围），HDR 感知的看图软件按 HDR10 显示；`nova ctl screenshot` 的返回值里是 `hdr` 键。`nova record` 与普通的 PNG 序列只用 SDR 画面（`video.mp4` 是 SDR，H.264）；HDR 录像要抓 EXR / PQ PNG 序列自己编码（HEVC Main10 + PQ），引擎不编码 HDR 视频。
- **验证**：`tests/projects/lib-tests/tests/hdr.test.ts`（PQ 已知值与往返、BT.2020 矩阵、HDR 曲线性质，以及 GPU 的 `tonemap.slang` / `uicomposite.slang` 在已知输入上与 CPU 公式一致）；`python tools/nova_tools/tonemap_suite.py --hdr`（离屏 R10G10B10A2 目标 + 16 位 PNG 读回，码值与解析公式最大差 0.7 个 10 位码）。真实 HDR10 显示器上的观感需要外部条件（本机显示器 HDR 关闭，只验证了 `hdr=pq` 的交换链能创建并呈现、无校验错误）。

## 栈的概念

| 栈 | 输入 | 位置 | 用途 |
|---|---|---|---|
| `renderer.effects` | 渲染分辨率的 HDR 场景 | TAA / 超分**之前** | 雾、大气透视、折射这类需要被抗锯齿处理的效果 |
| `renderer.post` | 输出分辨率、已抗锯齿的 HDR 图像 | 色调映射**之前** | 景深、运动模糊、泛光、镜头效果、调色 |

数据是线性 Rec.709 HDR（`rgba16float`，已乘曝光，1.0 = 曝光 1 下的漫反射白）。每个效果的 `apply(ctx, input)` 读 `input`，把结果写进 `ctx.acquire()` 取得的临时纹理并返回（没做事就返回 `input` 本身）；栈负责回收中间纹理。`PostContext` 提供尺寸、帧号、时间、`frameBuffer`、深度、运动向量（uv 单位）、曝光状态、物理相机（`renderer.physicalCamera`）和 `linearDepth()`（米，每帧只算一次）。**效果默认关闭（`enabled = false`），关闭的效果零开销**；一个栈里没有启用的效果时整个 pass 被跳过。

## 增加、替换、删除、排序

```ts
const renderer = new Renderer();
renderer.post.get<Bloom>("bloom")!.enabled = true;          // 打开
renderer.post.remove("film-grain");                          // 删除（并释放它的 GPU 对象）
renderer.post.replace("bloom", new MyBloom());              // 原位替换
renderer.post.add(new MyEffect(), "color-grade");           // 插到 color-grade 之前；省略第二个参数则追加到末尾
```

自己写一个效果：继承 `PostEffect`，给 `name`（栈里唯一），在 `apply` 里用 `createComputePipeline({ file: "xxx.slang" })` 惰性创建管线、`dispatchThreads`，`dispose()` 里释放。着色器参数块规则见 `gpu.md`（≤ 128 字节，`DescriptorHandle<T>` 字段，读写视图用 `.uav`）。内置效果的实现（`lib/nova/render/post/*.ts` 与 `lib/shaders/nova/post_*.slang`）就是范例。`installDefaultPostEffects(renderer)`（`post/index.ts`）在 `Renderer` 构造时把下面八个效果按顺序加进 `renderer.post`。

## 内置效果（`renderer.post` 的顺序）

参数里的“分辨率无关”指按图像高度（或 1080 行）换算，换分辨率外观不变。

| 名字（类） | 作用与主要参数 |
|---|---|
| `motion-blur`（`MotionBlur`） | 逐像素运动模糊（McGuire 2012：tile 最大速度 + 带深度顺序的 `taps` 次采样）。模糊长度 = 运动向量 × `min(1, 快门 / 帧时间)` × `intensity`。`shutter`（秒，缺省用 `physicalCamera.shutter`）、`maxBlur`（图像高度的比例，0.04）、`taps`（16）。不动的像素不花钱。 |
| `depth-of-field`（`DepthOfField`） | 物理相机景深：弥散圆 `c = f²/(N(S1−f))·\|S2−S1\|/S2`，用 `focalLength`、`aperture`、`focusDistance`，传感器宽度默认由相机视场角推出（`useCameraFov`，否则用 `sensorWidth`）。黄金角圆盘采样、近景/远景分层（近景模糊边缘半透明、锐利物体不接收背景渗色）。`maxBlur`（0.02）、`taps`（32）、`blades`（0 = 圆形光圈，3 到 12 = 多边形）、`bladeRotation`（度）。 |
| `bloom`（`Bloom`） | 能量守恒泛光：13 采样降采样链（最多 `levels` = 6 级）+ 3x3 帐篷上采样，每级与上一级按 `radius` 凸组合，`场景 = lerp(场景, 泛光, intensity)`；默认没有阈值（`threshold = 0`）。`intensity`（0.05，被散射的光的比例）、`radius`（0.65）。 |
| `lens-flare`（`LensFlare`） | 屏幕空间鬼影 + 光晕：1/4 分辨率提取高于 `threshold`（1.5）的亮部，沿通过画面中心的直线放 `ghosts`（5）个鬼影（`dispersal`，带色散 `chromaticAberration`、渐变色 `tint`），加 `haloWidth` 的光环；加法叠加，`intensity`（0.12）。 |
| `chromatic-aberration`（`ChromaticAberration`） | 横向色差：中心为零，左右边缘 `strength` 像素（1080 行图像上的像素，按高度缩放），红放大蓝缩小，`taps` 个波长采样。 |
| `vignette`（`Vignette`） | `style = "natural"`：镜头 cos⁴ 定律（用相机焦距比例算 θ），`intensity` 为应用程度；`"smooth"`：smoothstep，`radius`、`softness`（角落 = 1）。 |
| `film-grain`（`FilmGrain`） | 亮度相关胶片颗粒：以“级”（stops）为单位的乘性噪声，中间调最强，高光和暗部减弱。`intensity`（0.12 级）、`size`（1080 行上的像素）、`chroma`（0 单色，1 三通道独立）、`seed`。噪声只由像素、`ctx.frame` 和 `seed` 决定：同一帧永远得到同样的颗粒（可做黄金图），静止镜头里颗粒在动。 |
| `color-grade`（`ColorGrade`） | 色调映射前对线性 HDR 调色：`exposure`（EV）、`contrast`（以 0.18 为轴，按亮度缩放保持色相）、`saturation`，再加 3D LUT（见下）。 |

## 调色 LUT 与 OpenColorIO 子集

LUT 在对数 shaper 空间里取值，一张小表覆盖很大的 HDR 范围：`u = (log2(x / 0.18) + 10) / 16.5`，即 0..1 对应中灰上下 −10 … +6.5 档；输出再用反函数解码。所以恒等 `.cube` 不改变画面，为对数素材做的 LUT 可以直接用。超过 +6.5 档的高光按超出的倍数放大，不会被削平。多个变换在 CPU 上烘焙成一张 `lutSize`³（默认 33，或最大的 `.cube` 的大小，17 到 65）的 3D LUT，改变后惰性重烘焙，着色器里是三线性采样。

- `loadCube(路径)`：Adobe/Resolve `.cube`，1D 和 3D 都支持（`DOMAIN_MIN/MAX` 被忽略，输入总是 shaper 后的 0..1；格式错误抛 `NV-ASSET-0001`）。路径相对项目目录。
- `loadOcio(路径)`：**OpenColorIO 的一个子集，不是 OCIO 实现。** 没有色彩空间图、looks、display/view、角色，也没有 `direction: inverse`。它扫描文件里的 `!<FileTransform>`（只支持 `.cube`，路径相对配置文件）、`!<MatrixTransform>`、`!<ExponentTransform>`、`!<CDLTransform>`（HDR：上限不截断）、`!<ExposureContrastTransform>`（只支持 linear 风格），支持花括号（flow）写法和缩进（block）写法，`GroupTransform` 被穿透，按文件中出现的顺序串成一条链。其余变换被跳过并写进 `warnings`。请使用只含想要应用的链的配置文件。
- `setChain(ops)`：直接给 `ColorOp[]`（`matrix`、`exponent`、`cdl`、`exposureContrast`、`lut`）；`applyColorChain` 可在 CPU 上求值，便于测试。

## 自动曝光与物理曝光

`renderer.autoExposure` 现在用 256 档对数亮度直方图（−9 … +9 档，两个 dispatch：建直方图、解析）：丢掉最暗的 40% 和最亮的 10% 像素（暗地面和小太阳不决定曝光），在中间百分位上取平均，再按原来的时间常数（`autoExposureSpeed`）在对数空间里过渡。`exposureState[0].x`（曝光倍数）的约定不变。键值包含补偿：`toneMappingExposure`（和物理相机，若开启）使稳态曝光整体移动。

`renderer.physicalExposure = true`（默认关）：`EV100 = log2(N² / t · 100 / S)`（N 光圈、t 快门秒、S ISO），曝光倍数 `2^(13 − EV100)`，再乘 `toneMappingExposure`。参考 EV 是 13：默认相机（f/8、1/125 s、ISO 100，EV100 = 12.97）倍数为 1.0；每少一档光（光圈小一档、快门快一倍、ISO 低一半）倍数减半。注意 13 是本引擎的约定，不是物理的“晴天 16 法则”（那是 EV100 ≈ 15）；场景的光照单位（方向光默认 3 勒克斯）本身不是真实的日光照度。

## 性能与限制

2560x1440、RTX 5070 Ti Laptop，八个效果全开（`post` pass）约 1.8 ms（景深约 0.95、运动模糊约 0.2、泛光约 0.2、其余各约 0.05 到 0.1）。限制：景深是单层近/远分层的 gather，不处理半透明物体的深度；运动模糊不处理透明物体（它们不写运动向量）；镜头光晕是屏幕空间的，屏幕外的光源没有光晕；OCIO 只是上面说明的子集；`.cube` 在烘焙时用三线性插值（不是四面体插值）。
