# post：后处理栈（lib/nova/render/post.ts、lib/nova/render/post/*）

后处理效果是互相独立的 pass 对象（`PostEffect` 子类），按顺序放在渲染器的两个栈里，全部只用公共 API 写成（示例 16 是用户自己的 pass，示例 25 开启所有内置效果）。

## 色调映射

`renderer.toneMapping`（Three.js 常量，数值与 Three.js 一致）：`ACESFilmicToneMapping`（**默认**，Hill 拟合，黄金图都用它）、`AgXToneMapping`、`NeutralToneMapping`、`LinearToneMapping`（截断）、**`ACES2ToneMapping`**（nova 自己的常量 8）。也可以在 nova.json 写 `"render": { "toneMapping": "aces2" }`（`aces`、`aces2`、`agx`、`neutral`、`linear`），运行中 `nova ctl set render.toneMapping=aces2`。

**ACES 2.0 输出变换**（`tonemap.slang` 的 `aces2`，模式 4）：Hellwig 2022 JMh 外观模型（ACES 观看条件 L_A = 100、Y_b = 20、dim 周边）→ 在明度 J 上做 Daniele 色调曲线（参数同官方：g 1.15、c_d 10.013、t_1 0.04；中灰 0.18 映射到 0.10，即 10 尼特）→ 色度压缩（toe 函数、按色相的归一化、reach 色域上限）→ 对 Rec.709 的色域压缩（双曲线滚降，边界用二分法求）→ sRGB。特点：色相保持，中性灰逐位保持中性，高亮度的饱和色朝白色去饱和（不像 Hill 拟合那样偏色），曲线单调。输入是曝光后的线性 Rec.709（1.0 = 漫反射白），输出 0..1。**没有大 LUT**：只有一个 72 项的 reach 表和几个 3x3 矩阵，都在着色器里；`tools/aces2_reference.py` 是同一算法的 numpy 参考（`--tables` 打印着色器常量），GPU 输出与它在 64 个色块上逐像素相差 ≤ 0.2/255。偏离官方：没有读到官方 CTL（离线），是按公开的结构和常数重写的；输入输出都是 Rec.709（没有 AP0/AP1 一步，白点 D65）；色域边界用二分法代替尖点表；只有 SDR 100 尼特一档。和 Hill 拟合比：漫反射白 1.0 更暗（显示线性值 0.46，Hill 约 0.62），所以要同样的亮度就加曝光；饱和色更含蓄。开销：2560x1440 比 Hill 拟合多约 0.3 ms（每像素约 70 次 `pow`），所以不是默认。
- **HDR 输出（scRGB / PQ）**：和其它模式一样，先得到 0..1 的 SDR 画面，再由 HDR 肩部把超过漫反射白的亮度推向显示器峰值（`peakNits`，保持色相）；`aces2` 不随显示器峰值换曲线（官方 ACES 2.0 有 1000 尼特等档位，这里没有做）。HDR 路径已运行验证（无校验错误），没有在真实 HDR 显示器上看过。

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
