# ADR 0033：焦散（Q11）：光子图，混合与光栅模式的第一块焦散

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。对应 `docs/roadmap-quality.md` 的 Q11。FLIP 目标（四个新机位混合 ≤ 0.08）达到；已有机位不退化；GPU 开销目标（有投射体的场景 ≤ +1.0 ms @1440p，没有则 0）在多数机位达到，铬球 + 漫反射地板、水池两个机位没有达到（+1.3 到 +2.1 ms），见下；FFT 海洋（屏幕空间后效）没有覆盖，见"没有做的"。

## 背景

- 太阳（δ 光源）和点光经镜子、铬球、玻璃、水面聚到漫反射表面的光，阴影射线找不到：阴影射线只能直接看见灯，镜面链的另一端是个 δ 分布。混合与光栅模式因此没有焦散；路径追踪（pt）和参考追踪器靠"路径恰好撞上太阳盘"暴力累积，噪声大。
- Q8（ADR 0030）为了让 Q-Mirror 的 FLIP 达标改了场景：铬球机位的太阳从 5 lux 降到 2.5 lux，走廊的太阳与镜面平行并去掉了点光。这个缺口当时登记在 known-gaps.md。第一版场景里焦散占墙面亮度的 7–13%，`chrome` 在 5 lux 时混合 FLIP 为 0.101。

## 决定

### 1. 光子图（`lib/nova/render/caustics.ts`，`lib/shaders/nova/caustic*.slang`）

- **投射体（caster）**：光滑金属（`metalness > 0.5` 且 `roughness ≤ 0.15`）或透射（`transmission > 0.5`）的网格，场景里有才启用（`Caustics.update` 返回 false 时没有缓冲、没有 pass、`EnvData.caustic = kInvalid`，着色器里整条路径不走；空闲 120 帧后释放缓冲）。更粗糙的金属由太阳的下一事件估计照亮，不进光子图。
- **发射**：太阳从"发射平面"（所有实例包围球之外）上每个投射体包围盒沿太阳方向的投影矩形发出（最多 48 个投射体，其余合并成一个矩形）；点光/聚光向每个投射体的包围球发出锥形（最多 8 盏灯 × 24 个最近的投射体）。最多 256 个发射器，按累计概率二分选择；密度是该光所有发射器密度之和，光子通量 = 光色 / (N × 密度)。聚光衰减、范围窗、IES/cookie 剖面都在通量里。
- **光子链**（`caustic_photons.slang`，每光子一个线程）：镜面 `sampleSpecularDirection`（吞吐量 `specAlbedo + fmsEms`）；玻璃 `ptSampleDielectric`（通量 `w / eta²`，抵消 n² 缩放）带 Beer-Lambert 吸收；第 3 步起俄罗斯轮盘，最多 10 步；落在第一个非投射体表面，**只有发生过镜面事件才沉积**（直射光不进图，它们已有阴影射线）。
- **图**：世界空间哈希体素，和辐射缓存同款（ADR 0026）：格边 `cellSize`（默认 0.03 m）在 `lodDistance`（8 m）以外随距离翻倍，键含法线主轴桶（6 个），沿桶轴推半格，开放寻址 8 格。体素存辐照度（lux）：通量 / (格² / |n|₁)。`caustic_resolve.slang` 每帧把光子并入历史平均（`history` = 32 帧，随时间变长的平均 `1/n`），`staleFrames`（60）帧没有光子的体素驱逐。
- **读**：在表面平面内对四个体素双线性（体素的法线轴坐标取平面方程，倾斜表面也连续），`caustic.slang::lookup`。三处读者：混合第一表面（加进 `hs.emission`，不进降噪，所以清晰）、光栅第一表面、`rtscene.slang::directLightEx`（GI 命中点、反射链命中点、辐射缓存更新、pt/参考的路径顶点：当作多一项直接光）。
- **避免重复计数**：开了图时 `directLightEx` 在投射体顶点返回 0（太阳和灯的 NEE 在镜面/玻璃上的贡献已经在图里），例外是相机直接看到的光斑（第一个漫反射顶点之前的投射体顶点，`casterLight = !sawDiffuse`：没有光子把光带进眼睛）。pt 与参考关掉图（`nocaustic`）时靠暴力：路径刚经过折射后逃逸进太阳锥时计入太阳盘（`ptcore.slang::sunByHit`）。
- **参考模式**：同一张图，但密集：每次 `referencePhotons`（4194304）个光子，重置后连发 `referenceBurst`（16）次，`referenceCellSize` 0.015，历史无限，LOD 距离 16，容量 2^20。参考因此用的是和混合同一套代码，**不是独立的**；独立验证见下。

### 2. 数据布局与降成本（GPU）

第一版（四个独立缓冲，每体素读键再读数据，四个体素各一次探测链）在水池机位 1440p 上 +3.8 ms（resolve）+ 0.7 ms（光子 pass）。三项改动：

| 改动 | 作用 |
|---|---|
| 键和辐照度放进同一个 16 字节记录（`data` = uint4：rgb 的浮点位 + 键），四个体素的首探测一起发出 | 每体素一次取数而不是两次：resolve +3.8 → +2.0 ms（水池，1440p） |
| 块掩码：每 8×8×8 体素一个条目（带当前帧戳，resolve 给每个活体素周围两格内的块盖戳），读者先查自己体素所在的块 | 离任何焦散都远的像素只读一个小缓冲就返回，不碰体素表 |
| 间接光与镜中所见的命中点用**随机放置的单个体素**（`lookupStochastic`：在表面平面内均匀抖动 ±半格，选中体素的概率恰好等于双线性权重），只有相机直接看到的表面双线性 | 期望相同，取数 1/4；FLIP 不变（chrome 0.0579 → 0.0580，pool 0.0777 → 0.0778）；铬球机位 +2.8 → +1.3 ms |
| 反照率为 0 的表面（金属）不查图 | |
| 光子默认 131072/帧、容量 2^18（16 MB）、体素 0.03 m | 光子 pass 0.71 → 0.2–0.4 ms（调节光子数的数据：扫 32/128/256 k 光子 = 0.31/0.53/0.71 ms，基础开销 0.25 ms 是对 2^19 项的 resolve，容量减半后约 0.13 ms） |

2×2 小块局部哈希（一个缓存行装下双线性的四个体素）已实测：resolve 不变、光子 pass 变慢，已撤回（见下面"度量"之后的 GPU 开销一条）。

## 度量

`bench/scenes/q-mirror` 新增四个机位（`caustic-chrome`、`caustic-mirror`、`caustic-glass`、`caustic-pool`），参考 `bench/reference/q-mirror-caustic-*.png`（参考追踪器 16384 spp），`tools/nova_tools/quality_suite.py --scene mirror` 已接入，每个新机位限 0.08。场景是代码生成的、确定的：

- `caustic-chrome`：旧 chrome 机位的几何与完整的 5 lux 太阳，地板改成缎面瓷砖（粗糙金属地板不是漫反射接收面；太阳经粗糙度 0.25 的金属地板弹到墙上的光是 GI 不是焦散，见 known-gaps）。
- `caustic-mirror`：走廊（去掉了末端的墙，朝天开口）、斜射的 6 lux 太阳（左镜把光斑扔到地板和右镜上）、相机身后的点灯（点光自己的光晕会在镜中出现，所以放在所有画面之外）。
- `caustic-glass`：玻璃球、玻璃盒、铬球，太阳在它们身后，焦点落在朝相机一侧的地板上。
- `caustic-pool`：瓷砖池底，水面 0.8 m 高、200×200 的起伏折射网格（IOR 1.33，五个正弦波之和），低太阳；这是"水"的覆盖（见下）。

**混合对参考 FLIP（720p，90 帧，NRD）**：

| 机位 | 无焦散（`-nocaustic`） | 光子图 | pt（光子图） |
|---|---|---|---|
| caustic-chrome | 0.1025（旧场景 5 lux） | **0.0580** | 0.0477 |
| caustic-mirror | 0.1466（旧场景） | **0.0694** | 0.0488 |
| caustic-glass | 0.0637（旧场景） | **0.0466** | 0.0318 |
| caustic-pool | 0.5054 | **0.0778** | 0.0617 |

（"无焦散"一列是第一版场景在 `nocaustic` 下的数，为了说明图的作用；场景之后改过，表里新机位的数是最终场景。水池没有焦散时 FLIP 0.505：整个池底都是焦散网络。）

**已有机位不退化**。新参考追踪器带焦散，旧参考没有，所以 corridor/chrome/glass/gallery 四张参考用新追踪器重新生成（它们是真值，旧参考缺焦散正是那个已登记的限制）。对旧参考，新混合会变差（corridor 0.0788 → 0.0818、glass 0.0456 → 0.0554、gallery 0.0515 → 0.0559，chrome 0.0762 → 0.0727）——因为画面里多了旧参考没有的真焦散。对新参考：

| 机位 | Q8（ADR 0030）混合 | 现在混合 | Q8 pt | 现在 pt |
|---|---|---|---|---|
| corridor | 0.0788 | 0.0788 | 0.0430 | 0.0431 |
| chrome | 0.0762 | 0.0747 | 0.0656 | 0.0646 |
| glass | 0.0456 | 0.0426 | 0.0328 | 0.0297 |
| gallery | 0.0515 | 0.0471 | 0.0270 | 0.0261 |

**参数扫描**（混合 FLIP）：水池体素 0.04 → 0.03 → 0.025 m：0.0876 → 0.0776 → 0.0728（光子 256 k → 1 M）；光子 ×4 或历史 ×4 对 `caustic-mirror` 没有变化（0.0854 → 0.0867、0.0850）：残差不是光子噪声。水池场景自己把体素设成 0.025 m（水的聚焦线细）。

## 独立验证（参考也是光子图，所以单独核对）

1. **解析：平面镜**（`caustic-flat-linear`，线性色调映射）：一面平镜和一块平地板，太阳反射在地板上的增量应是镜面反射率 R 乘以直射太阳（反射光线与地板的夹角和太阳相同）。用 `sun0`（同场景无太阳）扣掉天空：实测 (光斑 − 直射)/直射 = 混合 **0.891**、参考 **0.866**，解析 R = 0.888（`0xf2f2f2` 金属的 F0）：混合 +0.3%，参考 −2.5%。
2. **暴力对照（铬球，粗糙度 0.03，非 δ 的瓣）**：`caustic-chrome-pathonly`（关掉图、不夹萤火虫，16384 spp 的纯路径追踪）对光子图参考：大部分区域 −1% 到 +7%（不夹的路径有萤火虫，球体反射区 +14% 到 +55% 是萤火虫），所以光子图参考与独立的暴力追踪一致。对完美镜面（粗糙度 0）暴力追踪不可靠：太阳盘经 δ 镜面只能被 NEE 的窄瓣碰到，所以镜面机位用上面的解析检查。
3. **水池（折射）对暴力追踪**：`caustic-pool-linear-sun5[-flat][-pathonly]`，16384 spp，扣掉同场景无太阳的天空部分，对全图求太阳贡献的均值。太阳降到 0.5 lux：6 lux 时暴力追踪的萤火虫（太阳盘只能被漫反射瓣随机碰到）被 8 位输出夹到 1.0，均值被低估到 0.31 倍，那个数不能用；降光后只有 0.2–0.4% 像素触顶。结果：起伏水面光子图参考 0.02364，暴力 0.02388（+1.0%）；平水面 0.02398 对 0.02470（+3.0%，平水面只有天空以外的一个均匀亮斑，萤火虫更少、样本更稀）；起伏相对平水面的太阳能量 −1.5%（折射聚焦只重分配能量，不增减）。水下焦散光子图与独立的暴力追踪在 1–3% 内一致，水池机位的参考可信。
4. **平水面解析**（`caustic-flat-linear-water`，5×5 的水片，2 lux）：太阳经水面折射落在底面的增量，解析（菲涅尔透射 × 直射 × 余弦）0.2488；混合 0.2483（−0.2%），光子图参考 0.2466（−0.9%），暴力 0.2356（−5%，萤火虫夹子）。

## 没有做的与限制

- **FFT 海洋（`Ocean` 后效）没有覆盖**。它是屏幕空间对 FFT 高度场的光线步进，不在 TLAS 里（ADR 0015 第 8 条：场景里的物体不会倒映在水面上，海里的物体也看不到焦散），参考追踪器也不画它，没有真值可比。海洋保留自己的解析海底焦散图样（`ocean_render.slang::causticPattern`）。**水用网格覆盖**：折射材质的水面网格（`MeshPhysicalMaterial` 的 `transmission: 1`、`ior: 1.33`）就是投射体，水池机位是它的度量。把海洋接进光子 pass（光子沿太阳方向对 FFT 高度场步进、用斜率贴图折射，再进 TLAS 找海里的接收面）是可做的独立工作，登记在 known-gaps。
- **GPU 开销（1440p，混合，p50，开 − 关焦散，两次平均）**：

  | 机位 | 开 − 关 | 机位 | 开 − 关 |
  |---|---|---|---|
  | corridor | +0.55 | caustic-chrome | +1.32 |
  | chrome | +1.43 | caustic-mirror | +0.74 |
  | glass | +0.81 | caustic-glass | +0.97 |
  | gallery | −0.03 | caustic-pool | +2.06 |

  **第二轮优化（Q11 收尾）没有把铬球和水池压进 +1.0**，实测数据：每个 pass 的 GPU 时间（1440p，水池，`passes` 表）里 `caustics`（光子）0.41 ms，其余 +1.6–1.7 ms 全在 `resolve`（混合的第一表面/水下链读图）。试过并实测：(1) 把读图在着色器入口直接短路（映射在、读图不做）：resolve 与无焦散相同，所以多出来的时间全是读图本身，不是着色器变大或寄存器压力；(2) 随机读（二次及以后的漫反射顶点）去掉块掩码：水池 +1.7 → +1.7，无变化；(3) 掩码读与四个体素读同时发出（少一次往返）：铬球 +1.4 → +1.2（在噪声内），水池无变化；(4) 把读图提到阴影光线之前以藏住延迟：水池 +2.0 → +2.6、铬球 +1.4 → +1.8，更差（寄存器压力），已撤回；(5) 2×2 小块局部哈希（四个双线性体素落在一条 64 字节缓存线内，步长按块）：resolve 无变化，光子 pass 反而 0.21 → 0.38 ms（相邻体素的原子加争用同一条线），已撤回；(6) 便宜的乘法异或哈希（把 4 轮混合减到 1 轮）：FLIP 严重退化（水池 0.078 → 0.175、镜廊 0.069 → 0.109，乘积异或的前置碰撞在规则体素网格上有结构），已撤回。结论：读图是延迟受限而不是取数或算术受限（resolve 着色器占用率低，每个像素一条 掩码→体素→探测 的依赖链），用的取数条数、哈希算术和缓存线布局都不是瓶颈。剩下的方向（降分辨率读图加联合上采样、屏幕空间的受光区早退）要新增一个 pass 和一张目标，改动面超出本次；最终开销见上表，铬球 +1.4、水池 +2.0，仍超过 +1.0，如实记录。

  没有投射体的场景：缓冲、pass、着色器分支都不存在，q-gi room 的 pass 列表里没有 `caustics`；`-nocaustic` 与 Q8 之前的 1440p 基线相差 +1%（corridor 23.88 → 24.29，chrome 18.09 → 18.32，glass 16.91 → 17.12，gallery 19.40 → 19.40，含另一条工作线对共享着色器的改动与时钟漂移，无法进一步拆分）。有投射体的场景六个达标，铬球 + 漫反射地板（+1.3/+1.4）和全屏折射的水池（+2.1）超过 +1.0：这两个机位里几乎每个像素都要读图（水池每个像素是玻璃链的命中点，第一表面双线性每像素 4 次取数）。
- **容量**：默认 2^18 个体素（3 cm 格）约覆盖 236 m² 的受光接收面。体素表满时（8 次探测失败）光子被丢弃，这不再是静默的：着色器把丢掉的光子数记在累加缓冲末尾，CPU 每 60 帧异步读回上一帧的数，丢失超过发射数的 1% 时 `console.error` 一次（"caustics: the photon map is full ..."，写明当前容量；实测水池 `cap16` 在第 65 帧报 54396 of 131072），应提高 `renderer.caustics.capacity` 或增大格子。选的是报警而不是自动降光子密度：降密度要知道哪里满了，而满是局部的（接收面的某一片），全局降密度会让没满的地方变暗。验证里 40×40 m 的水片曾因此得到偏暗的参考，缩到 5×5 后与解析一致。
- 只有太阳和点光/聚光是光源；面光源、自发光网格、天空光不发光子。只有"镜面/折射 → 漫反射"的光路：焦散光再经漫反射弹起来由辐射缓存带（缓存更新里的 `directLight` 读图）。
- 动态：图是历史平均（32 帧），移动的灯/投射体的焦散有最多 32 帧的拖尾；场景里投射体超过 48 个（太阳）或 24 个（每盏灯）时合并/截断发射矩形，效率下降。
- 体素格的曲面伪影：曲面（球、圆柱）上的体素台阶在参考里也有（1.5 cm 格），FLIP 里留下很小的结构残差。

## 黄金图

全部带黄金图的示例与演示（demos/hero-combat 除外，不碰）跑了一遍。55 个黄金图（含变体）中 53 个在限内，不需要更新。两个因真焦散而变化，已用 `nova test <project> --update-golden` 重新生成：

| 项目 | 更新前 FLIP（限 0.02） | 原因 | 关焦散（`render.caustics=false`）对旧黄金图 |
|---|---|---|---|
| examples/28-area-lights | 0.0392 | 粗糙度 0.12 的铬球把点灯/聚光聚到地板上（真焦散） | 0.0033 |
| examples/30-refraction | 0.0261 | 玻璃球与玻璃盒在地板上的焦散，球体里太阳高光改由图给出 | 0.0101 |

关焦散时两张都回到旧黄金图附近，所以变化全部来自本任务。更新后复查 FLIP 0.00000。

## 复现

```
python tools/nova_tools/quality_suite.py --scene mirror --modes hybrid,pt            # 八个机位，新的四个限 0.08
python tools/nova_tools/quality_suite.py --scene mirror --make-reference caustic-chrome caustic-mirror caustic-glass caustic-pool
python tools/nova_tools/quality_suite.py --scene mirror --views caustic-pool --flags nocaustic   # 关图（暴力）
python tools/nova_tools/quality_suite.py --scene mirror --modes hybrid --extra res=2560x1440     # 1440p 的 gpu_ms（FLIP 在此分辨率无意义）
```

机位的旗标（`view=caustic-pool-<flag>`）：`nocaustic`（关图）、`pathonly`（关图并去掉参考的萤火虫夹子：暴力对照）、`cellN`（体素 N 毫米）、`phN`（光子 N × 1024 / 帧）、`hisN`（历史帧数）、`lodN`、`stN`（驱逐帧数）、`capN`（容量 N × 1024）、`linear`（不做色调曲线，用于测量）、`sunN`（水池：太阳 N/10 lux）、`flat`（水池：无波浪）；`caustic-flat` 是解析检查机位（`sun0` 无太阳，`water` 换成水片）。运行时开关：`renderer.caustics.enabled`、nova.json `render.caustics`、ctl `render.caustics`。

## 第三轮（GPU 开销，2026-12-09）：单独的"首表面读图"pass 试过，没有用，已撤回

目标仍是铬球（caustic-chrome）和水池（caustic-pool）机位 1440p 开 − 关焦散 ≤ +1.0 ms。第二轮留下的方向是"降分辨率读图加联合上采样，新增一个 pass"。先做了它的全分辨率形式来检验假设（读图的延迟在低占用率的 resolve 里藏不住，放进自己的小核就能藏住）：`caustic_first.slang` 在 resolve 之前对每个像素用可见度缓冲重建首表面（位置、几何法线），读一次图，写 `rgba16float` 辐照度纹理，resolve 只取一个纹素（索引经焦散表发布，resolve 的参数块已到 128 字节上限，不能加句柄）。FLIP 与原来逐位相同（caustic-chrome 0.0580、caustic-pool 0.0778），但 GPU 没有降：

| 1440p（混合，两次平均） | 无焦散 resolve | 有焦散 resolve | caustics pass（光子 + 首表面） | 开 − 关总计 |
|---|---|---|---|---|
| caustic-chrome | 9.1 | 10.3 | 0.6–1.0（光子单独 0.41） | +2.0 |
| caustic-pool | 19.7 | 22.1 | 0.6–1.0 | +3.0 |

（同一时段 GPU 被其他进程占用，绝对值比第二轮高约 0.5 ms，但 resolve 的差值才是要看的数：把首表面读图拿出 resolve 之后它仍然多出 +1.2（铬球）和 +2.4 ms（水池），新 pass 本身又加了约 0.2–0.5 ms。）

**消融（定位真正的成本）**：把 `directLightEx` 里的随机单体素读 `lookupStochastic` 临时短路为"没找到"：resolve 回到无焦散的 +0.2（铬球 10.3 → 9.3）和 +1.2（水池 22.1 → 20.8）。也就是说铬球 +1.3 里约 +1.0、水池 +2.1 里约 +1.4 是**路径顶点上的读图**（GI 反弹的命中点、铬球/水面链里镜中所见的命中点），不是相机直接看到的首表面（那一次双线性读图只占约 0.2 ms）。这些读图发生在 resolve 内部的光线追踪命中着色里，没法搬到屏幕空间的前置 pass（需要路径的命中点）。短路后 FLIP 严重退化（caustic-mirror 0.0694 → 0.1687，caustic-pool 0.0778 → 0.1505，caustic-chrome 0.0580 → 0.0619），所以不能去掉。

结论：撤回首表面 pass（代码、纹理、表里的索引全部还原，resolve 与 `rtscene.slang` 与第二轮逐字相同，FLIP 与数据不变）。"降分辨率读图加联合上采样"对这两个机位不适用：成本不在首表面，而在路径顶点的读图，它们的位置在路径里，没有可以降分辨率的屏幕空间量。剩下没试的方向：对随机读图按线程组整块抽样（整个 wave 一起读或一起跳过，权重 ×N；逐像素抽样没用，因为 wave 里只要有一条车道读，整个 wave 就等同一条依赖链）；把顶点读图改成"光子图的屏幕空间缓存"需要新的数据结构，改动面更大。铬球 +1.3、水池 +2.1 ms 仍未达标，如实记录；FLIP 全部不退化。


## 第四轮（GPU 开销，2026-12-09）：路径顶点读图按波整体抽样，试过，没有用，已撤回

目标不变（铬球 +1.3、水池 +2.1 ms，1440p 开 − 关，≤ +1.0）。试了第三轮留下的方向"随机读图按线程组整块抽样"：`directLightEx` 里非首表面的顶点读图（`crisp = false`，GI 命中点、镜中/水下链）先取 `WaveReadLaneFirst(nextFloat(rng))` 当门，整个波一起决定读还是跳过，读时权重 × 1/份额（无偏），跳过的波不发任何随机内存读。

| 份额 | caustic-chrome | caustic-mirror | caustic-glass | caustic-pool |
|---|---|---|---|---|
| 1（原样） | 0.0580 | 0.0692 | 0.0466 | 0.0778 |
| 0.5 | 0.0580 | 0.0726 | 0.0466 | 0.0792 |
| 0.25 | 0.0581 | 0.0781 | 0.0466 | **0.0818（超 0.08）** |

FLIP 是混合 720p，对同一批参考；份额越小噪声越大（降噪器平均掉一部分，水池和镜面机位最敏感）。GPU（1440p，同一进程环境交替跑三轮，外部进程占用 GPU 时有 36–60 ms 的离群值，已剔除，取干净的组）：无焦散 chrome 14.5 / pool 21.6 ms；份额 1：15.9–16.0 / 23.8；份额 0.5：15.7 / 23.8。即**开 − 关 chrome +1.4、pool +2.2，份额 0.5 没有任何变化**（份额 0.25 也在噪声内）。

结论：撤回（代码与第三轮逐字相同，FLIP 与数据不变）。随机读图的**内存流量不是成本**：整个波跳过读也不省时间。第三轮的消融（把读图短路成"没找到"省 +1.0/+1.4 ms）之所以有效，是因为它同时让编译器丢掉了 `lookupStochastic` 与 `causticViewFromTable` 的代码，改变的是 resolve 着色器的寄存器占用/占用率，不是读取本身。所以下一步该做的是降低 resolve 里这段代码的寄存器足迹（例如把"读图 + 双线性权重 + 探测循环"挪进一个只在命中处调用的小函数/独立的光线命中着色阶段，或像第三轮提过的那样把顶点读图改读辐射缓存里已吸收焦散的缓存值，让 resolve 完全不带这段代码）。这轮没有做（预算），铬球 +1.4、水池 +2.2 ms 仍未达标，如实记录；FLIP 全部不退化（无投射体的场景仍无缓冲无 pass）。

## 首表面与反弹查询拆分实验（2026-12-09）

同机 1440p、90 帧，两轮取 p50 的均值。现有路径的铬球/水池首轮增量约 +2.24/+1.67 ms，恢复原路径后复测为 +1.67/+2.47 ms。检查整个 wave 的占用掩码再查询，得到 +1.98/+2.57 ms。把光栅可见表面的焦散查询从混合 resolve 提到独立全分辨率着色器，得到 +1.17/+2.68 ms。将光子辐照度与占用掩码改为只读描述符，得到 +1.37/+2.34 ms。三个方案的 720p FLIP 都与原路径一致到四位小数，水池仍高于 +1.0 ms，实验已回退。反弹顶点按 wave 取样一半的补充实验得到 +1.57/+1.91 ms，水池 FLIP 由 0.0778 升到 0.0881，超过 0.08，已撤回。

水池的大部分焦散出现在水面折射后的反弹顶点。辐射缓存现有通道记录顶点之后的入射光，已经包含后续顶点的焦散。缓存当前顶点的焦散时，需要独立的辐照度通道、查询未命中时的光子图回退和独立的更新策略。


## Post-1.0 follow-up: occupancy-mask guard for stochastic path queries (2026-12-10)

The stochastic one-voxel path lookup was guarded with the existing live-block mask before probing the photon table. The mask is stamped for blocks within two voxels of every live deposit, covering the stochastic sample's at-most-one-cell displacement. Four 1440p runs per view (two caustic-on and two off) gave mean on-minus-off cost +1.858 ms for caustic-chrome and +2.482 ms for caustic-pool; the existing path was +1.67/+2.47 ms in the prior paired run. FLIP was unchanged to three decimals (pool 0.077803 vs 0.077825). The guard did not produce a useful performance gain and was reverted.


## Post-1.0 follow-up: reuse the slot hash as the photon-map key (2026-12-10)

`hashOf` originally ran a second `causticMix` for the stored key after computing the slot hash. It now reuses the full 32-bit slot hash as the key, remapping the reserved zero value to `0xffffffff`. The real-time map is rebuilt/cleared per frame, so this changes no persistent map format. Four alternating 1440p on/off pairs measured median caustic overhead of +1.580 ms for caustic-chrome (individual deltas 1.603/1.455/1.647/1.557 ms) and +2.384 ms for caustic-pool (2.365/2.397/2.371/2.412 ms), versus the preceding paired baseline +1.67/+2.47 ms. The improvement is repeatable but small; both remain above +1.0 ms. Q-Mirror 720p hybrid FLIP was unchanged to three decimals: chrome 0.057994, pool 0.077825; all other caustic and existing mirror views also remained within their limits. Retain this low-risk hash simplification, but record Q11 GPU as not passed.


A further hash reduction that combined the three voxel coordinates with fixed multipliers and XOR before one avalanche was rejected. Although its 1440p on/off timings looked lower (+1.62 ms chrome, +2.11 ms pool in the initial pair), Q-Mirror 720p hybrid FLIP regressed sharply: chrome 0.0574, mirror 0.1095, glass 0.0462, pool 0.1750 (the mirror and pool limits are 0.08). The mixer did not distribute these regular world-grid coordinates adequately for this linear-probed table. The coordinate mixer was restored to its nested avalanche; only reuse of the nested full 32-bit hash as key remains.


## Post-1.0 follow-up: stochastic first-surface lookup trial (2026-12-10)

Replaced the camera-visible bilinear four-voxel caustic lookup in raster/hybrid resolve with the existing one-voxel stochastic estimator (per-pixel/frame RNG); indirect path lookups were unchanged. At 576 frames, Q-Mirror hybrid FLIP was chrome/mirror/glass/pool 0.059437/0.079636/0.048054/0.073668. At 120 frames, the four existing views were corridor/chrome/glass/gallery 0.079760/0.074894/0.043085/0.048340. All were below their 0.08-or-higher limits, but the mirror view was within 0.0004 of its 0.08 gate, compared with the deterministic lookup's prior 0.0694. Four alternating 1440p on/off pairs measured median overhead +1.2525 ms chrome and +2.361 ms pool; the former improved relative to the preceding +1.580 ms observation, while the latter did not materially improve. A 16-frame Latin-hypercube-style stratification of the two stochastic offsets did not improve convergence (576-frame mirror FLIP 0.079502 vs 0.079636). Because image margin collapsed and neither performance gate passed, the stochastic screen-space lookup was reverted; direct views remain bilinear.

## FFT ocean forward irradiance field (2026-12-09 Pacific)

Commit 110629d forward-projects sunlight through the displaced FFT wave surface. Four subcell rays per 0.5 m cell use Snell refraction, Fresnel transmission, and incident-flux weighting. Integer atomic flux accumulation preserves folds and focusing above unit irradiance. The camera-relative 128 m window stores eight depth slices at 0/1/2/4/8/16/32/64 m. Both FFT displacement and slope fields are sampled in world coordinates using their individual physical periods. The optional public PostContext.rayScene API provides the current TLAS, instances, and materials for pre-entry sunlight occlusion.

Field-generation tests establish flat-water conservation, sinusoidal focusing, agreement with a separate continuous CPU wave integral, and pre-entry DXR occlusion. Final scene composition still combines the legacy procedural modulation with focus minus one and modulates already-shaded receiver radiance. Separating solar direct irradiance from ambient/indirect/emissive terms, receiver orientation, and underwater receiver-to-wave visibility remains outstanding. The independent wave-field tests alone do not establish full-scene reference agreement.

- `nova test tests/projects/p12-fx` passed all seven tests. Flat-water error was below 0.001, focused irradiance exceeded 1.3 and fell below 0.8, mean energy error was below 0.02, RMS against the independent CPU integral was below 0.06, and shadowed DXR flux was below 0.001.
- `nova test examples/39-ocean --golden` measured FLIP 0.019296 against the 0.03 limit. Raster/hybrid/pt each ran 420 frames with validation enabled across the underwater transition. All reported zero validation errors, zero live objects, audited=true, and script faulted=false.
- Four alternating 2560x1440 hybrid caustic-on/off pairs measured GPU p50 increments of +0.290/+0.292/+0.065/+0.368 ms, median +0.291 ms. This establishes the ocean field cost for that configuration.

## Photon lookup and redundant glass shading experiments (2026-12-09 Pacific)

Probing the bilinear taps sequentially to reduce register lifetimes measured 1440p caustic overhead +1.468 ms chrome and +2.318 ms pool. A unified bilinear/stochastic probe loop measured +1.479/+2.172 ms and 720p chrome/mirror/glass/pool FLIP 0.059003/0.078659/0.047819/0.073618. Neither reached the +1.0 ms gate, so both lookup experiments were reverted.

An early hybrid glass-camera-path return skips shading work whose result was subsequently overwritten. With reflection still evaluated, chrome/pool overhead was +1.460/+2.036 ms and pool/glass FLIP 0.072876/0.047810. Also omitting the redundant reflection trace measured overhead +1.522/+1.785 ms, with pool/glass FLIP 0.072911/0.047811. Pool whole-frame time fell from approximately 24.3 ms to 19.3 ms. Further regression is required before retaining the early-return variant. The +1.0 ms mesh-caustic overhead gate remains open.

## FFT 海洋接收面：折射太阳的直接光合成（2026-12-10）

承接 110629d 的前向辐照度场（上一节写的“最终合成仍是旧程序化调制乘在已着色辐射上、接收面朝向和水下可见度未做”），这一轮把水下接收面的**直接太阳项**换成物理量，环境光、间接光、自发光不动。

**做法**（`ocean_render.slang` 的 `receivers` 入口，`NOVA_OCEAN_SHADOWS` 变体，需要 `PostContext.rayScene()` 给出 TLAS 与 dfg）：

1. 由深度重建水下接收点；做一次短段 `traceClosest` 取该表面的材质与插值法线（深度图本身没有材质），`makeBsdf`；
2. 平水折射太阳方向（Snell，n = 1.33）、精确非偏振 Fresnel 透射、水平面通量到垂直辐照度的归一化（`sun.y * T / cosθt`）、前向场的聚焦因子 `focus`、RGB Beer 吸收 `exp(-absorb * 深度 / cosθt)`；
3. 折射太阳的 BRDF（`evalDirect`，用接收面自己的朝向和材质），沿水下折射路径验证遮挡（`occludedMask`）；
4. 减去原先空气侧已经算进 HDR 的直接太阳项（同一个材质，沿原太阳方向的可见度；hybrid/pt 用光线，raster 用 CSM 与接触阴影），**只返回差值**乘以 `Ocean.caustics`；unlit/背面跳过；
5. 水下相机看海底和水上相机经折射看海底两处使用同一份结果。

**独立 pass**：这段代码最初写在 `main`（全屏水着色器）里，1440p 混合配对增量中位 +0.956 ms、单组最高 +1.043 ms，超过 +1.0 ms。消融（examples/39-ocean，接收面像素只占画面一小块）：去掉两处遮挡查询 +1.05（没变）、去掉前向场的水下遮挡查询 +0.99（−0.06）、**代码留在 main 但永不执行 +0.45，整段 `return` 在最前面 −0.13**、返回在取材质之后 +0.41。即成本主要是这段代码把全屏水着色器的寄存器占用顶高，不是接收面的计算。于是拆成 `receivers` 入口：先对全屏跑一遍，没有接收面的像素直接写零，有的写差值，结果放在一张 `ctx.acquire` 的临时贴图里（索引放进接收面场景表的第 8 项），`main` 只在原来的两处读它。拆开后五组交替配对增量 +0.694/+0.581/+0.666/+0.911/+0.661 ms，**中位 +0.666 ms，最高 +0.911 ms**（1440p 混合，`examples/39-ocean`，120 帧，开 − 关 `ocean.caustics`）。限制：这个视角里接收面像素很少；水下相机贴着海底、画面大半是接收面时，成本会随接收面像素数增长，没有为这种最坏情形单独测。

**前向场的遮挡**：每条折射光子沿路径做一次最近水下 blocker 查询，blocker 之前的深度片照常累计；接收面所在的那个深度片之后才被挡掉，避免相邻两片插值时把接收面自己压暗（blockerDistance + 0.02 < travel 才跳过）。

**API**：`PostContext.rayScene()` 新增字段全部是可选的（`dfg`、`linearClamp`、`shadow`、`rayTracedSun`、`pathTraced`），已有的自定义 `PostContext` 实现仍然合法；缺 `dfg`/`linearClamp` 时 `Ocean` 退回旧的程序化焦散图样（`causticsScale`）。`Ocean.caustics = 0` 现在同时关掉前向场和接收面修正。

**独立数值测试**（`tests/projects/p12-fx/tests/ocean-receiver.test.ts`，加上 `ocean-caustics.test.ts` 新增的水下 blocker 用例；`nova test tests/projects/p12-fx` 8 个全过）：平水、无吸收/散射/泡沫时开/关焦散的 HDR 比值是精确 Fresnel 透射（误差 < 0.003）；斜入射太阳；倾斜接收面朝向；环境光不变；换成 MeshBasicMaterial 后自发光不变（< 0.001）；吸收随深度；接收面被水下物体遮挡时直接项为零。

**黄金图**：`examples/39-ocean` 对旧图 FLIP 0.131（> 0.03）。看了旧图、新图、热图和桥墩放大对照：差异在近处水体（旧图整体更亮更青：G 通道均值近景 0.483 → 0.355，中景 0.349 → 0.288；天空和远景不变）和桥墩水下部分（旧图出现青色亮条，新图没有）。原因：旧图把程序化焦散图样（`causticPattern * 4`）乘在已被完整太阳照亮、也没有经过水吸收的 -14 m 海底和桥墩水下部分上；新图里这些表面只剩折射并被水吸收后的太阳加原有环境光，水体更暗更偏蓝绿，是预期的物理变化，不是放大环境光或自发光。已更新基线（`--update-golden`，复测 FLIP 0.00000）。`examples/40-terrain` 0.00093、`demos/open-world` 默认/raster/hybrid/pt 0.00159/0.00106/0.00118/0.00140，均未变。`examples/39-ocean` raster/hybrid/pt 各 420 帧 `validation=on`（含水下过渡）：0 错误、0 存活对象，脚本无故障。

**仍未做**：多解输运只有标量聚焦，没有方向分布（用平水折射方向对接收面着色）；深度片之间的短查询是近似；原太阳项用光线可见度，与 raster CSM 的细节会有差别；FFT 海洋仍不在 TLAS 和参考追踪器里，没有对真值的 FLIP；没有水下相机贴海底的最坏情形性能数据。

## 玻璃相机路径提前返回与无局部灯特化（2026-12-10）

提交 f3161fd。**玻璃**：hybrid 的透射表面本来先算 AO、阴影、反射、GI 和着色，最后被完整 `ptPath` 的结果整个覆盖。现在把 `ptPath` 提到这些之前，写齐 hybrid 信号和引导缓冲（GI 写空，镜面命中距离按 1e4）后直接返回；`directLightEx` 的 `crisp` 参数改为 `cameraRay && step == 0`（折射链之后的第一个漫反射顶点走随机焦散读图）。Q-Mirror hybrid（720p）：corridor/chrome/glass/gallery 0.079765/0.074785/0.043096/0.048424，caustic chrome/mirror/glass/pool 0.059003/0.078659/0.047812/0.073120，全部不退化。raster 不走这条路径（`hy` 无效）；raster 的 caustic-pool 在 120 帧下 FLIP 0.385，没有对 HEAD 做同条件对照，它不受本改动影响，原因未查。**无局部灯**：`NOVA_NO_LOCAL_LIGHTS` 粘性变体，场景从未出现过局部灯就不编译 `rtscene.slang` 和 `lighting.slang` 里的局部灯循环；灯第一次出现（动态添加）时重编一次 resolve（测试覆盖 raster 与 hybrid：加灯后画面变化，移除并重置时间历史后恢复）。效果：q-skin face/eye 1440p 整帧约 −0.07/−0.2 ms；Q11 的开关增量在这个构建上没有进入 +1.0 ms（三组中位 chrome +1.709、pool +1.903 ms；更早只做玻璃提前返回时 chrome/pool 为 +1.437/+1.377 ms，两次测量在同一机器的噪声之内，没有证据表明无局部灯特化改善了焦散增量）。**Q11 的网格焦散 GPU 门槛（+1.0 ms）仍未通过。**
