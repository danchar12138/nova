# ADR 0028：无上限的带阴影局部灯（Q7）与 ReSTIR GI（Q2）

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。对应 `docs/roadmap-quality.md` 的 Q7 和 Q2。Q7 做完（两项数字目标有一项没达到，见下）；Q2 做完并经度量，**默认关闭**，因为目标没有全部达到。

## 背景

- 光栅和混合直接光路径里只有前 8 盏 `castShadow` 的局部灯有光追阴影，其余灯不被遮挡（NR-L001）。
- ADR 0026 之后，间接光的噪声和残余误差靠降噪；没有空间时间复用。ADR 0026 的度量基线：Q-GI hybrid 均值 0.059，pt 均值 0.041，B2 pt（256 帧累积，NRD）0.043 / 0.0408 / 0.0576，B2 hybrid（窗口，DLSS 性能档）0.069 / 0.073 / 0.098。

## 决定

### Q7：每像素射线预算与重要性抽样

- `lib/shaders/nova/lightshadow.slang`：`LocalShadowSet`（4 个槽：灯编号、可见度系数、`active`、`traced` 位）、`localLightImportance`（亮度 × 衰减 × 锥体 × `N·L`）、`lightIsCrisp`（点/聚光灯、半径 ≤ 0.25 m）。
- `rtreflect.slang::traceLocalShadows`：遍历像素所在簇的灯列表（`lightListLookup`），`castShadow` 的灯按重要性加权，最重的 32 盏作候选（数组）。够得着的灯 ≤ 4 盏：全部追踪（精确）。更多：权重占总权重 ≥ 1/4 的灯（至多 2 盏）必追，其余预算（共 `kLocalShadowRays` = 4 条射线）按权重分层抽样，可见度乘 `W/(R·w)`，没抽中为 0（对被遮挡贡献之和的无偏估计）。预算 4 是度量出来的：6 条射线让 q-lights 混合多 5.7 ms，4 条加下面的聚光锥分簇后 +1.94 ms；FLIP 与射线数无关（试过 32 条，没变化），误差由降噪的模糊决定而不是抽样噪声。
- `lightcull.slang`：聚光灯用簇包围球对锥体做保守测试，结果与原来相同，但不在锥里的簇不再带这盏灯（q-lights 64 盏灯的主要节省）。
- **精确直接光不进降噪**（混合）：追踪的太阳、精确追踪的小灯（`lightIsCrisp`）和不投影的小灯加进 `HybridShading.emission`（合成里不降噪的通道），不再混进 NRD 的漫反射/镜面信号。原因：NRD 把几乎二值的阴影边缘和太阳斑糊掉，成了混合模式 FLIP 的下限。随机抽样的灯、面光源、`LightCloud`、间接光仍然降噪。
- `rtscene.slang::directLight`（参考与 pt 的二次顶点）：灯数 > 8 时从 8 个均匀候选里按同一重要性函数重采样，原来均匀选一盏。
- **无光追的光栅回退**：回退只有太阳的 CSM + PCSS，**没有点光/聚光阴影图，局部灯不被遮挡**。这是文档化的限制（`docs/known-gaps.md`）；无光追硬件上带阴影的局部灯数量不再有"前 8 盏"概念，而是全都不投影。
- 旁带修复（影响 Q7/Q2 的度量）：GI 射线未命中时的天空取样原先读 `envSpecular(env, dir, 0.6)`（偏亮的模糊天空 mip），改成 0.0，混合间接光偏暗的约 1.5% 由此回来。

**度量**（`bench/scenes/q-lights`：64 盏带阴影聚光灯的广场 `plaza` 和庭院 `court`，加柱子、箱子、雕像；参考 `bench/reference/q-lights-{plaza,court}.png`，16384 spp；`python tools/nova_tools/quality_suite.py --scene lights`，RTX 5070 Ti Laptop，无头 1280x720）：

| 机位 | hybrid FLIP | pt FLIP（静止累积 256 帧） | hybrid GPU | pt GPU |
|---|---|---|---|---|
| plaza | 0.0594 | 0.0275 | 6.37 ms | 8.14 ms |
| court | **0.0730** | 0.0323 | 6.59 ms | 8.16 ms |

- 目标 hybrid ≤ 0.06：plaza 达到，**court 0.073 没达到**。剩下的差距是降噪后的间接光和阴影内的暗部（混合间接光整体偏暗，见 Q2），不是射线数或灯数。
- 目标 pt ≤ 0.04：达到（ReSTIR 开时 0.0223 / 0.0289）。
- GPU 相对 8 灯版本（`plaza-l8` 视图，同场景只有 8 盏灯投影）：hybrid +1.94 ms（resolve 1.93 → 3.80 ms），**超出目标 +1.5 ms**；pt +1.3 ms。灯数再多，开销按够得着像素的灯数缓慢增长（簇列表长度），不按灯总数。
- 稳定性（相邻帧 FLIP）：hybrid 0.0039 / 0.0045，pt 0.0031 / 0.0039。

### Q2：ReSTIR GI

实现：`lib/nova/render/restirgi.ts`（`renderer.restirGi`）+ `restirgi.slang`（水库、雅可比、目标函数）、`restirgi_temporal.slang`、`restirgi_spatial.slang`、`restirgi_touch.slang`；resolve 写初始水库（混合：GI 射线命中点的着色 = 自发光 + 直接光 + 辐射缓存；pt：第一个漫反射顶点之后的整条路径尾巴，即 ReSTIR PT 的第一顶点复用，缓存仍是路径终止项）。时间复用（运动矢量、位置/法线检查、可见度射线、M 上限 12）+ 空间复用（5 个邻居、半径 20 px、雅可比 0.1–10 之外丢弃、每个候选一条可见度射线、`Z` 含其他候选的可见度，无偏）。缓冲 128 字节/像素。设计与公式见 `docs/architecture/render.md` 的"ReSTIR GI"。ctl `render.restirGi`、nova.json `render.restirGi` / `render.restirGiHybrid`。

**度量**（Q-GI 套件，`--flags restir` 打开；基线 = ADR 0026 的数字；"默认" = ReSTIR 关、含 Q7 的修改）：

| 机位 | 基线 pt | pt 默认（关） | pt ReSTIR 开 | 基线 hybrid | hybrid 默认（关） |
|---|---|---|---|---|---|
| room | — | 0.0609 | 0.0465 | — | 0.0731 |
| leak | — | 0.0366 | 0.0266 | — | 0.0447 |
| corridor | — | 0.0261 | 0.0206 | — | 0.0283 |
| 均值 | 0.041 | 0.0412 | **0.0312（−24%）** | 0.059 | **0.0487（−17%）** |

（ADR 0026 只记了均值，没有分机位的 hybrid/pt 基线。）pt 的 stab（相邻帧 FLIP）：关 0.0019 / 0.0009 / 0.0007，开 0.0015 / 0.0005 / 0.0005，更稳；GPU：关 6.2 / 6.2 / 5.8 ms，开 7.6 / 7.4 / 7.1 ms（+1.3 ms）。封闭炉能量误差 1.22%，白炉 0.19%。

**B2（examples/10-city）**：

- hybrid，窗口 + DLSS 性能档：0.069 / 0.073 / 0.098（与 ADR 0026 相同，ReSTIR 在混合里关）；`nova bench` 渲染 107 fps（≥ 62 达到）；B4（`bench/scenes/b4-lights`）118 fps（达到）。
- pt，无头 NRD、256 帧累积（`bench/reference/b2-{a,b,c}.png`）：基线与 ReSTIR 关 0.0430 / 0.0408 / 0.0576；**ReSTIR 开 0.0582 / 0.0545 / 0.0706（+35%，退化）**。

**为什么默认关**：目标是 Q-GI 视图和 B2 相机的 FLIP 都比 ADR 0026 低 ≥ 20%，且 a/b/c 不超过 0.10、稳定性不退化、hybrid B2/B4 ≥ 62 fps。达到的：pt 的 Q-GI 三个机位都 −21% 到 −27%、稳定性更好、fps 达标。没达到的：

1. **混合里 ReSTIR 没有收益**：混合 Q-GI 的 −17% 全部来自 Q7 的"精确直接光不进降噪"和天空 mip 修复（ReSTIR 开关前后数字相同到四位）。混合剩下的误差是**偏差**而不是方差：间接光受光区域整体偏暗 15–20%（房间均值约 −5.5%，DDGI/缓存的低频插值和单次反弹截断），重采样只能降方差，修不了偏差。所以混合默认关，`restirGi.hybrid` 保留（`--flags restir` 可测）。
2. **B2 的 pt 相机退化 35%**（上表）。定位：空间复用的问题。同一份 B2 pt 的变体（a / c 机位）：只用时间复用（`spatialNeighbors = 0`）0.0431 / 0.0575，与基线持平（没有收益也没有退化）；关时间复用只留空间 0.0643 / 0.0738；`historyCap` 3：0.0587 / 0.0709；空间半径 6 px：0.0569 / 0.0753；2 个邻居半径 10：0.0464 / 0.0587；把时间和空间的位置阈值收紧到 1/4 没有变化（所以不是跨表面误复用）。Q-GI 的同类变体：`rs0`（只时间复用）pt 均值 0.0415，与关（0.0412）相同，所以 Q-GI 的 −24% 完全来自空间复用。结论：空间复用在室内小场景有效，在城市尺度的 B2 上有害，原因没有找到（怀疑城市里远距离样本的目标函数 `lum(L)·cosθ` 对天空样本偏向太强、与 NRD 的混合权重相互作用），按规则不为了数字强开。
3. B2 相机 c 在 pt 开启 ReSTIR 时 0.0706 仍 ≤ 0.10，a/b/c 的上限没有被突破，但"相对基线 −20%"没有达到。

**默认**：`restirGi.enabled = false`（pt 和混合都关）。想要 Q-GI 那类室内间接光的 pt 用户可以打开 `render.restirGi`；城市级场景不建议。

## 偏离与限制

- hybrid q-lights court FLIP 0.073 > 0.06、hybrid GPU +1.94 ms > +1.5 ms：Q7 未达的两项（见上）。
- 无光追的光栅没有局部灯阴影（文档化限制）。
- 每像素 4 条阴影射线，候选 32 盏；够得着像素的灯远多于此时噪声较大，由降噪/累积处理。
- Q2 目标未全部达到：默认关（上文），不改变任何现有画面。
- 黄金图：ReSTIR 默认关，因此 Q2 不改变黄金图。Q7（精确直接光不降噪、天空 mip 修复）改变了混合画面：`examples/32-hybrid` 0.0376 ≤ 0.09，`35-materials` 0.0082 ≤ 0.05，`13-point-lights` 0.0193 ≤ 0.02，`33-rt-reflections`、`34-path-tracing`、`10-city`、`28-area-lights`、`46-quality`、`43-village` 近 0，都在容差内，没有重生成任何黄金图。`demos/open-world`（0.118 > 0.04，raster 变体也 0.059 > 0.03，来自云的改动）和 `demos/hero-combat`（0.114 > 0.09，混合 + 雾）超限，但属于体积（雾、云）的改动范围，这一波没有重生成，留给负责体积的人在其改动稳定后重生成。
- 调试层：q-lights hybrid/pt（ReSTIR 开）、q-gi hybrid（ReSTIR 开）validation 0 错误。

## 复现

```
python tools/nova_tools/quality_suite.py --modes hybrid,pt                # Q-GI，默认
python tools/nova_tools/quality_suite.py --modes pt --flags restir        # Q-GI，ReSTIR 开
python tools/nova_tools/quality_suite.py --scene lights --modes hybrid,pt # Q-Lights
python tools/nova.py bench examples/10-city mode=hybrid windowed=1 upscaler=dlss quality=performance
```

**对账（2026-12-08，最终状态）**：q-lights hybrid 0.0593/0.0725、pt 0.0275/0.0323，Q-GI 均值 pt 0.0412、hybrid 0.0483，FLIP 与上文一致。pt Q-GI（ReSTIR 关）GPU 现为 7.3 / 7.0 / 6.8 ms，高于上文的 6.2 / 6.2 / 5.8 ms（+1.0 ms，`resolve` 5.4 ms 稳定，重复三次 ±0.02）：没有版本控制无法逐个二分，已排除焦散（把 `causticMapOn` 固定为假只少 0.2 ms）；hybrid 各机位相对记录的变化 ≤ 0.4 ms，所以这是 pt 路径上 Q8–Q11 共享着色器的累计增长，未处理，见 roadmap-quality 的遗留。

**更新（2026-12-09）**：上面的 +1.0 ms 修掉了：pt Q-GI GPU 现为 6.17 / 5.94 / 5.78 ms。原因和修法见 docs/known-gaps.md“性能回退与修复”（resolve 着色器按模式与场景内容编译成变体，没有用到的特性不再占寄存器）。
