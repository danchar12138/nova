# ADR 0034：成像管线（Q10）：默认色调映射改为 ACES 2.0，HDR10 PQ 完整路径

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。对应 `docs/roadmap-quality.md` 的 Q10。默认选择有数据依据（本文和 `bench/tonemap/`），HDR 路径通过自动化验证（`hdr.test.ts`、`tools/nova_tools/tonemap_suite.py --hdr`）；真实 HDR10 显示器上的观感需要外部条件，没有验证。

## 背景

- ADR 0007 第 4 条把默认色调映射定为 ACES 的 Hill 拟合，理由是官方 ACES 2.0 需要大 LUT 和色域映射；后来（ADR 0019）ACES 2.0 做成了可选项（解析实现，无大 LUT），但默认没动。PLAN 的默认值表（§ 默认色调映射）和"默认值合理"一条写的都是 ACES 2.0。
- HDR 只验证到 scRGB：着色器里有 PQ 输出的雏形，没有被使用也没有测试；HDR 的曲线是"SDR 曲线 + 超过漫反射白的亮度直接加一个指数肩部"，会把 SDR 曲线的高光压缩算两遍；UI 在 HDR 下的亮度、HDR 截图格式、峰值亮度配置都没有定义。

## 选项（默认色调映射）

对比对象：ACES（Hill 拟合）、ACES 2.0（自研解析版）、AgX（Troy Sobotka 的解析版，引擎已有）、Khronos PBR Neutral（引擎已有，便宜）。四个算子都有 numpy 版（`tonemap_suite.py`），`--card` 用 `bench/scenes/q-tonemap`（96 个自发光色块，场景线性值已知）逐个算子渲染并与 numpy 比：最大差 0.29/255，所以下面的数字就是着色器的数字。**不用 FLIP 对参考比色调映射**：参考路径追踪器的输出也要过同一个色调映射，FLIP 比的是光照而不是算子。度量：

- (a) 色相偏移：OKLab 色相角，输出对输入，高饱和高亮（36 个色相 × 0..6 档亮度）；
- (b) 过曝区细节：1x 到 64x 的渐变是否单调、1x–16x 之间有多少个不同的 8 位码、8x 处每档的码值斜率、第一个削平（任一通道 255）的位置；
- (c) 中灰与肤色：18% 灰的显示值与中性轴的色度，ColorChecker 24 色块和 4 个另加肤色的 ΔE00（对"色度学"画面，即色块自己的 sRGB 值），原始的，和把中灰曝光对齐之后的（先去掉亮度整体偏移，只看色彩保真）。

合成刺激（`bench/tonemap/synthetic.json`）：

| 度量 | ACES (Hill) | **ACES 2.0** | AgX | Neutral |
|---|---|---|---|---|
| 高亮色相偏移 均值 / p95 / 最大（度） | 12.8 / 38.6 / 62.2 | **2.2 / 7.0 / 15.8** | 11.3 / 26.6 / 46.8 | 3.0 / 13.2 / 21.2 |
| 亮红 +3 档、亮蓝 +3 档的色相偏移（度） | +29.4、+38.9（偏橙黄、偏紫） | **+0.2、+13.3** | −9.0、+19.6 | −10.5、+20.2 |
| 中性渐变开始削平（档，相对漫反射白） | 4.35 | **6 档内不削平** | 4.03 | 3.78 |
| 1x–16x 之间不同的 8 位码（中性 / 橙色） | 49 / 75 | **70 / 89** | 53 / 68 | 16 / 50 |
| 8x 处每档码值（中性 / 橙色） | 5 / 7 | **10 / 14** | 7 / 10 | 0 / 11 |
| 渐变单调 | 是 | 是 | 是 | 是 |
| 18% 灰（显示线性 / L*） | 0.106 / 38.8 | 0.100 / 37.8 | 0.215 / 53.4 | 0.140 / 44.2 |
| 灰轴最大色度 C* | 0.0 | 0.01 | 0.02 | 0.0 |
| ColorChecker ΔE00 原始 / 中灰对齐 | 8.9 / 3.1 | 11.7 / 3.5 | 4.9 / 4.2 | 4.6 / 3.5 |
| 肤色 ΔE00 原始 / 中灰对齐 | 9.1 / 4.7 | 11.8 / 4.1 | 5.7 / 4.7 | 4.4 / 3.8 |
| 肤色色相偏移，中灰对齐（度） | 5.5 | **0.2** | 3.6 | 2.4 |

读法：ACES 2.0 的色相保持和高光细节明显最好（Hill 把亮红推向橙黄、亮蓝推向紫，AgX 也推蓝和橙，Neutral 只在蓝上有 13–20°）；肤色色相几乎不动。原始 ΔE00 里 ACES 2.0 最差，是因为它的曲线本来就比 sRGB 暗、对比高（漫反射白 1.0 → 显示线性 0.46，Hill 0.62），这是亮度整体偏移而不是色彩失真：把中灰曝光对齐后，肤色 ΔE00 ACES 2.0 4.1，优于 Hill 和 AgX（4.7），只有 Neutral 3.8 略低（Neutral 的代价是 3.8 档就削平、高光细节只有 16 个码）。Hill 在原始值上看着不错，是因为它在中间调抬得更亮；它的问题在高饱和高亮（偏色）和 4 档之后的削平。

场景（`bench/tonemap/scenes.json`，`scenes.png` 每行一个场景、四列依次 ACES / ACES 2.0 / AgX / Neutral，场景线性 HDR 取自 `hdr=on tonemap=none paper-white=80` 的 EXR，光栅模式 960x540）：

每格：高饱和高亮（输入亮度 > 1、OKLab 色度 > 0.05）的平均色相偏移 / 高光像素（亮度 > 1）里削平（8 位码 ≥ 254）的比例 / 高光的不同 8 位码个数。`—`：该场景没有足够的高饱和高光像素（< 100 个）。没列出的 8 个场景（q-gi corridor、q-skin profile、q-foliage dapple、q-fog hall、q-mirror corridor/chrome、26 sunrise/noon）高光很少，结果在 `scenes.json` 里，趋势一致。`scenes.png` 的行依次是 q-skin face、q-foliage lamp、q-fog shafts (sunset)、q-lights plaza (night)、b4-lights (neon city)、26 sunset、26 dusk、15 highlight ramp、14 material gallery、q-gi room（四列依次 ACES / ACES 2.0 / AgX / Neutral）。

| 场景（高光占比） | ACES (Hill) | **ACES 2.0** | AgX | Neutral |
|---|---|---|---|---|
| q-skin face（3.3%） | 9.1° / 0% / 30 | 0.5° / 0% / 32 | 6.7° / 0% / 26 | 0.7° / 0% / 36 |
| q-foliage lamp（33.1%） | 7.7° / 0% / 49 | 1.5° / 0% / 63 | 5.1° / 0% / 48 | 1.6° / 28% / 32 |
| q-fog shafts (sunset)（2.9%） | 12.6° / 0% / 34 | 0.4° / 0% / 41 | 11.1° / 0% / 31 | 2.0° / 0% / 20 |
| q-lights plaza (night)（10.9%） | 14.0° / 0% / 54 | 0.6° / 0% / 69 | 9.3° / 0% / 56 | 1.1° / 9% / 68 |
| b4-lights (neon city)（0.3%） | —° / 76% / 46 | —° / 0% / 58 | —° / 66% / 47 | 6.7° / 84% / 42 |
| 26 sunset（6.8%） | 13.0° / 2% / 47 | 0.3° / 0% / 61 | 12.0° / 1% / 46 | 2.2° / 7% / 46 |
| 26 dusk（9.0%） | 16.3° / 6% / 43 | 0.3° / 1% / 54 | 13.4° / 2% / 39 | 2.3° / 5% / 43 |
| 15 highlight ramp（4.2%） | —° / 33% / 48 | —° / 0% / 73 | —° / 33% / 54 | 0.5° / 66% / 25 |
| 14 material gallery（1.6%） | 1.5° / 0% / 34 | 1.5° / 0% / 35 | 13.9° / 0% / 31 | 0.3° / 0% / 21 |
| q-gi room（4.1%） | —° / 0% / 40 | —° / 0% / 52 | —° / 0% / 39 | 1.5° / 41% / 29 |

场景里的结论和合成刺激一致：ACES 2.0 的色相偏移 0.3–1.5°（Hill 7.7–16.3°，只有材质陈列室 1.5°；AgX 5.1–13.9°，Neutral 0.3–6.7°）；高光几乎不削平（Hill 在高亮渐变和霓虹城里 33% / 76%，AgX 33% / 66%，Neutral 66% / 84%，ACES 2.0 都是 0%）；高光里不同的 8 位码最多。ACES 2.0 的画面在高光占比大的场景里平均 L* 比 Hill 低 2–8（见上文）；Neutral 在日落/黄昏的高光（太阳盘周围）排序相关为负（−0.55 / −0.42：它为保持颜色把最亮处压得比次亮处还暗，原因是其去饱和项），不单调。

## 决定

1. **默认色调映射改为 ACES 2.0**（`renderer.toneMapping` 的初始值；nova.json `render.toneMapping` 缺省 = `aces2`）。依据：色相保持（合成刺激 2.2° 对 Hill 12.8°；场景里的日落雾、夜晚广场、皮肤脸、植被灯机位同样是 0.4–1.5° 对 8–14°）、高光不早削平（6 档内无削平，每档码值最多）、肤色色相不动；与 PLAN 的默认值表一致；HDR 与 SDR 用同一个算子。代价：2560x1440 约 +0.3 ms（`pow` 多）；漫反射白显示得比 Hill 暗约 26%（线性），所有项目的画面整体偏暗一档以内、对比略高，要同样亮度就加曝光（`toneMappingExposure`）；大气示例的曝光是自动补偿，几乎看不出。
2. **没选 AgX**：中灰抬得最高（0.215，要降曝光才对得上），高亮色相偏移 11.3°，4 档就削平；它的优点是肤色色度 ΔE 小，ACES 2.0 在中灰对齐后同样小。**没选 Neutral**：色相最接近 ACES 2.0，但 3.8 档削平、高光只有 16 个码（它是为"产品颜色不变"设计的，不做高光滚降）；保留作为可选项。Hill 拟合保留，`ACESFilmicToneMapping`（Three.js 兼容常量）与 `"toneMapping": "aces"` 仍给它。
3. **改默认就重生成黄金图**：`nova test --golden` 逐个看失败列表，确认变化只来自色调映射（亮度和饱和度的整体变化，没有结构变化），再 `--update-golden`；清单见"黄金图"一节。
4. **HDR 的色调曲线**（`tonemap.slang` 的 `hdrExtend`）：不把 SDR 曲线乘峰值。场景亮度 0.5（中灰上约 1.5 档）以下输出就是 SDR 算子的画面，所以同样的曝光在 SDR 和 HDR 下是同一张画面（肤色、中灰、漫反射白不变）；之上是指数肩部 `h(y) = g_k + (R − g_k)(1 − exp(−(y − 0.5)·s_k/(R − g_k)))`，`g_k`、`s_k` 是 SDR 算子中性轴在膝点的值和斜率（着色器里数值求），`R = peakNits / paperWhiteNits`：C¹ 连续、单调、梯度不为零、渐近线是峰值。颜色是 SDR 算子的结果乘 `h(y)/g(y)`（`y` 是像素亮度，`g` 是 SDR 中性轴曲线），保持色相和 SDR 的高亮去饱和，最后整体缩放使通道不超过 `R`。`None`/`Linear` 在 HDR 下原样输出场景色。
5. **HDR10 PQ 完整路径**：`hdr=pq`（或 nova.json `render.hdr: "pq"`）：交换链 `R10G10B10A2_UNORM` + `DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020`（`SwapChain::enableHdr(true)`），着色器输出 PQ 码值（Rec.2020 原色，纸白 × 色调映射值 → 尼特 → BT.2087 矩阵 → ST.2084 逆 EOTF，加 ±0.5/1023 抖动）；渲染图的呈现 blit 多一个 `rgb10a2unorm` 管线；`hdr=on` 仍是 scRGB（`R16G16B16A16_FLOAT`，系统合成，1.0 = 80 nit）。PQ/BT.2020 公式在 `lib/shaders/nova/hdr.slang`（GPU）和 `lib/nova/render/hdr.ts`（CPU，导出，带 @example）。
6. **纸白和峰值**：`renderer.paperWhiteNits`（默认 203，BT.2408；限制 20–1000）、`renderer.peakNits`（默认显示器报告的 `MaxLuminance`，若它在 HDR10 模式且 ≥ 400，否则 1000；限制 80–10000）；nova.json `render.paperWhiteNits` / `render.peakNits`（`"auto"` 也行）、命令行 `paper-white=`、`peak-nits=`、`nova ctl set render.paperWhiteNits=…`。
7. **曝光适配**：曝光在色调映射之前按场景线性值施加，SDR 和 HDR 共用（自动曝光、物理相机、`toneMappingExposure` 都不知道输出格式）；因此不需要为 HDR 重调曝光：纸白只缩放绝对亮度，峰值只决定膝点以上的余量。`hdr.test.ts` 里"HDR 在膝点以下等于 SDR 的线性值"一条固定了这个不变量。
8. **UI**：`uicomposite.slang` 在线性光里混合：scRGB 里 UI 的 sRGB 颜色解码后乘 `paperWhiteNits/80`；PQ 里先把场景码值解成尼特，混合，再编码。UI 白 = 纸白。
9. **截图和录像**：scRGB 写 EXR（原有）；PQ 写 `.pq.png`：16 位 RGB PNG（10 位码值按位复制扩成 16 位，满度仍是满度），带 `cICP` 块（BT.2020 / PQ / 单位矩阵 / 全范围）；`nova ctl screenshot` 返回的键是 `hdr`（EXR 是 `exr`）。SDR PNG 与黄金图不受影响。录像（`nova record`）仍是 SDR H.264；HDR 视频要自己用 EXR / PQ PNG 序列编码（HEVC Main10），引擎不编 HDR 视频（Media Foundation 的编码路径没有做 10 位）。

## 对验收的影响

- 默认选择及依据：本文。
- HDR 通过自动化验证：
  - `tests/projects/lib-tests/tests/hdr.test.ts`（`nova test`）：PQ 已知值（0.1 nit … 10000 nit，203 nit = 0.5807、1000 nit = 0.7518）与往返、BT.2020 矩阵、HDR 曲线性质（膝点以下等于 SDR、斜率连续、严格单调、渐近峰值、无余量时回到 SDR）；GPU：`tonemap.slang` 在四个算子上的灰阶梯与 CPU 曲线一致（相对 1% + 0.004）、颜色保持色相和 SDR 画面、`None` 的 PQ 编码对 BT.2020 公式 ≤ 1.5 个 10 位码、PQ 与 scRGB 画面一致、峰值/纸白参数生效；`uicomposite.slang`：UI 白在 scRGB 和 PQ 里都是纸白，PQ 里在线性光混合。
  - `python tools/nova_tools/tonemap_suite.py --hdr`：`hdr=pq` 的离屏 R10G10B10A2 目标渲染 q-tonemap 卡片，读回 16 位 PNG：`none` 与解析公式最大差 0.7 个 10 位码；ACES / ACES 2.0 的灰阶与解析 HDR 曲线最大差 0.6 / 0.5 个码；有 `cICP 9,16,0,1`；无 EXR。
  - 窗口模式 `hdr=pq` 与 `hdr=on`：交换链创建、设色彩空间、呈现 30 帧，校验层 0 个错误（本机显示器 HDR 关闭，系统把它合成到 SDR）。
- 真实显示器上的峰值/纸白观感、DLSS-G 在 HDR 交换链上的行为：需要外部条件（HDR10 显示器），登记在 `docs/known-gaps.md`。

## 黄金图

改默认色调映射影响全部有黄金图的项目：**46 个示例 + 3 个演示（ai-game、hero-combat、open-world；共 56 张图，含变体 05 fsr、22 的 4x、46 的 low/ultra、open-world 的 hybrid/pt/raster）**。模板只有 `golden` 规格、没有基线图，不受影响。

做法：旧基线先备份，`nova test <项目> --update-golden` 逐个更新，再逐张对比新旧：

- 01 / 02 / 04（不经色调映射的纯色画面）逐像素不变；
- 其余 43 个项目的变化都是整体亮度和饱和度：平均像素值降 0–18（8 位），例如 05-pbr-spheres 150 → 134、30-refraction 139 → 126、open-world 80 → 77；没有结构变化（形状、位置、UI 布局都一样）；
- 天空：30-refraction 的天空从 (139,168,193) 变为 (129,146,165)，更暗更灰的蓝，open-world 的天空和云仍是蓝天白云、云有层次。这是 ACES 2.0 比 Hill 暗约 26% 的结果（见"决定"第 1 条），不是损坏；
- 抽看了 30-refraction、open-world 的新旧截图，其余看了均值和差值。

随后 `nova test <项目> --golden` 对这 49 个项目逐个跑，全部通过。

## 后果

- 默认外观变了：漫反射白更暗、高亮不偏色。想要旧外观：`"render": { "toneMapping": "aces" }`。第三方项目（`nova new` 的模板）也跟着变，不需要改。
- 选项、公式和度量都有脚本（`tonemap_suite.py`）：之后调算子或加新算子，`--card` 是"numpy 版 = 着色器"的检查，`--synthetic` / `--scenes` 重新出表。
- ACES 2.0 的偏离（没读到官方 CTL、Rec.709 输入输出、二分法求色域边界、SDR 只有 100 尼特一档）仍在 `known-gaps.md`；HDR 不用官方的 1000 尼特档，而是上面第 4 条的肩部（用 SDR 算子的画面当膝点以下，之上自己定义）。
- `hdr=pq` 的 DLSS-G / Streamline 行为没有验证（HDR 交换链格式是 R10G10B10A2，Streamline 的 HUD-less 标签格式仍是 rgba16f 画布）。

**对账（2026-12-08）**：默认色调映射改变后，参考图 `bench/reference/b2-{a,b,c}.png`（2026-12-05，Hill 拟合）没有跟着重出，B2 pt 对它们变成 0.251/0.123/0.190；改用 `tonemap=aces` 重跑恰好是 0.0430/0.0407/0.0576（改变前的值），所以只是参考过期。已在默认 ACES 2.0 下重出（`tools/make_reference.py`），新值 pt 0.0362/0.0367/0.0490。q-gi/fog/foliage/lights/mirror/skin 的场景固定 `ACESFilmicToneMapping`，对应的参考图是 Hill 拟合出的，没有变化。

**post-1.0 更新（2026-12-09，性能收尾）**：实现保持“解析、无 LUT”，没有改。tonemap 的 ACES 2.0 是 0.17 ms（Hill 0.06），B2 的 P15-1 帧时间余量改由 DDGI 混合 pass 补回（`ddgi_blend.slang` 的光线方向每线程组算一次，B2 89.6 → 98.8 fps，见 `docs/known-gaps.md`“性能回退与修复”），所以没有为 0.1 ms 引入查表。若以后要查表，约束是：输出与解析版最大差 ≤ 1/255、FLIP ≤ 0.001（`tools/aces2_reference.py` 是数值参考，`tonemap_suite.py --card/--hdr` 与 `hdr.test.ts` 逐像素对照），表 ≤ 256 项的 1D 或 ≤ 64×64 的 2D；`acesNl` 及其逆的粗表误差会进入色度，建议只表化 J 的色调曲线（J → Jts），或者对色域边界做“保守下界表”（Mc / 0.75 小于下界的像素跳过当前的探测，其余走现有路径，结果与解析版逐位相同）。
