# ADR 0031：植被与虚拟网格进光追（Q3）

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。对应 `docs/roadmap-quality.md` 的 Q3。FLIP 目标（每机位 ≤ 0.08）和 B7 开销目标（≤ +1 ms）都达到；Mega Geometry 式簇 BLAS 评估后不做，理由和数据见下。

## 背景

- 植被（`traced = false` 的实例网格）只被光栅化，只有补充的级联阴影图给它投太阳阴影（ADR 0019）：不在反射、漫反射 GI、局部灯阴影里。反射一棵树的镜面、树荫下的颜色渗透、点光源在树叶上的影子都缺失。
- 虚拟网格在光追里只有一个 8192 面的粗代理，26 万面的岩石在镜子里是一个多面体，轮廓和阴影都对不上绘制的表面。
- 参考路径追踪器（`render.mode=reference`）与混合共用 `rtscene.slang`/`ptcore.slang`，它遇到 `traced = false` 的网格同样看不见，所以参考本身对植被不是真值。

## 度量先行

新场景 `bench/scenes/q-foliage`（程序化、确定性、手放植物，风速 0）：`mirror`（镜面旁的树和草丛）、`lamp`（点光源在树叶上投影）、`bleed`（树冠下的颜色渗透）、`dapple`（树冠透下的光斑）、`rock`（铜色金属虚拟网格岩石在镜子里的轮廓）、`rock2`（磨砂岩石，镜头贴近镜面）。参考 `bench/reference/q-foliage-<机位>.png`（16384 spp，`render.mode=reference`），接入 `python tools/nova_tools/quality_suite.py --scene foliage`，每机位上限 0.08。`old` 标志复现旧行为（`traced:false` 的植物，`rayLodTriangles=[8192]`）。

## 决定

### 1. 参考追踪器追踪未追踪网格和完整虚拟网格

`renderer.ts::prepare`/`updateAccel`：参考模式下所有网格都 `traced`，跳过 `rayProxy` 的替身，虚拟网格用 `referenceMesh()`（完整三角形，不简化）。版面哈希带参考标志，所以切换模式重建。`referenceMesh()` 只在 `instanceVersion` 变化时标记整个矩阵更新：第一版每帧都标记，每帧重打包使累积被重置，岩石参考 20 分钟不收敛，现在 1 分钟。

### 2. 植被：限量的简化代理（`fx/vegetation.ts`）

- 绘制网格仍是 `traced = false`（TLAS 不因植物数量变化重建）。另有 `rayOnly` + `rayProxy` 的实例化代理网格：每个物种每个近处部件一个、远处一个，几何是部件三角形 ≤ `rayTriangles`（1024）时的原几何，否则 meshopt 简化；只装最近的 `rayBudget`（1024）棵、`rayDistance`（默认 `lodDistance`，草 14 m）以内的植物，随栅格实例列表重填，每帧最多一个物种。
- 近处植物被代理完全覆盖时 `shadowFromProxy` 为真：补充阴影图不再画它们（`INSTANCE_PROXIED_CASTER`），太阳阴影只算一次；光栅与路径模式没有光追太阳阴影时仍用补充阴影图。
- 新物种 `canopy`：alpha 测试（0.5）的双面叶片卡（`MeshBuilder.card`，150 张）、树干、远处一个团块。alpha 在命中着色的 any-hit（`acceptCandidate`）里处理。
- `new Vegetation({ traced: false })` 关闭代理；`plants` 手放植物；`terrain` 可以是任何 `VegetationGround`（高度函数）；`prewarm(camera)` 一次摆完所有物种；风速 0 时不摆动。
- **修了一个已有的缺陷**：`cone()` 和 `blob()` 的三角形绕序是向内的。光栅用双面光照看不出来，光追的背面判定（`dot(geometric, rayDir) > 0`）让树干和树冠在反射里全黑；绕序改为外向。这也让 `40-terrain` 和 `open-world` 的树变亮（旧黄金图里的树偏暗，是同一个缺陷）。

### 3. 虚拟网格：按距离选级的代理（`virtualmesh.ts`）

`rayProxies(x, y, z)`：每个实例按 `包围球半径 × 最大缩放 / 到相机的距离` 选 `rayLodTriangles`（2048 / 16384 / 131072，不超过源网格）里的一级，阈值 `rayLodAngles`（0.02、0.09），15% 滞后；每级一个实例化网格，首次用到才生成（容器的程序化来源由 `native.vgProxyMesh` 按任意三角形数重新生成，作者给的网格用 meshopt 简化）；实例按级压紧，成员或 `instanceVersion` 变了才重写矩阵。旧接口 `rayProxy(maxTriangles)` 保留。

### 4. 代理的背面剔除（`Mesh.rayCullBack`）

岩石机位（`rock2`，磨砂）出现满屏黑色麻点：13 万面的代理表面与光栅画出的表面差零点几毫米，绘制表面上的点在代理的下面，射线先撞上代理的背面，被自己遮住。代理是封闭的不透明体，所以射线剔除背面：TLAS 实例不设 `TriangleCullDisable`（`accel.ts`：`(cullBack ? 0 : 1)`），`traceClosest`/`occludedMask` 带 `RAY_FLAG_CULL_BACK_FACING_TRIANGLES`（`rtscene.slang`）。透射/透明的网格不设。DXR 默认的正面是顺时针，对应引擎的逆时针外向绕序；试过 `TriangleFrontCounterclockwise`，更差（rock 0.0718、rock2 0.1044，镜子里全黑），去掉了。没有设标志的实例（所有别的网格）两面都看，行为与以前相同（该光线标志只剔除实例标志允许剔除的）。

## 度量

RTX 5070 Ti Laptop，无头 1280x720，`python tools/nova_tools/quality_suite.py --scene foliage --modes hybrid`（NRD，90 帧）：

| 机位 | 旧（`old`） | 之后 | 稳定性 | GPU ms |
|---|---|---|---|---|
| mirror | 0.1538 | **0.0455** | 0.0036 | 3.6 |
| lamp | 0.1331 | **0.0390** | 0.0046 | 4.5 |
| bleed | 0.1061 | **0.0528** | 0.0023 | 4.0 |
| dapple | 0.1066 | **0.0350** | 0.0027 | 3.5 |
| rock | 0.0622 | **0.0519** | 0.0031 | 4.4 |
| rock2 | 0.1132 | **0.0621** | 0.0032 | 5.6 |

平均 0.0477。每机位 ≤ 0.08：达到。中间尝试（岩石机位，无剔除 / 剔除加 CCW 标志 / 最终）：rock 0.0584 / 0.0718 / 0.0519，rock2 0.0846 / 0.1044 / 0.0621。

**B7 帧时间**（`nova bench bench/scenes/b7-world runs=3 frames=300 mode=hybrid`，交替跑两轮；`view=notrace` 是旧行为，植被不进光追）：

| | GPU p50 | GPU p95 | 渲染线程 CPU p50 | 游戏线程 p50 |
|---|---|---|---|---|
| 旧（notrace）| 17.15 / 17.39 | 18.64 / 19.15 | 16.97 / 17.23 | 9.39 / 9.95 |
| 之后 | 16.02 / 15.99 | 17.53 / 17.70 | 15.87 / 15.75 | 9.50 / 10.07 |

增加 ≤ 1 ms：达到（实际少 1.1 到 1.4 ms：旧行为的补充阴影图每帧画一遍全部未追踪植物，`shadows` 0.27 ms，而代理让它们在光追阴影里；`resolve` 在旧行为下反而更慢，8.1 对 6.8 ms，原因没有深究）。机器是共享的，同一代码两次运行相差 1 ms 以上，所以交替跑两轮取一致方向。

## Mega Geometry（簇 BLAS）评估：不做

- 它是 NVAPI 的簇操作（`NvAPI_D3D12_*Cluster*`），只有 NVIDIA 驱动提供；NVRHI 头里有，但本构建 `NVRHI_D3D12_WITH_DXRCLUSTER=0`，`third_party` 里没有 NVAPI SDK，要引入一个闭源 SDK，并且别的显卡要保留当前的 BLAS 路径，所以是第二套路径。
- 要用上它，每个光追着色器（阴影、反射、GI、缓存、参考）命中时要从虚拟几何的页表里取三角形属性（现在是读普通的顶点/索引缓冲），改动面是整个 `rtscene.slang`。
- 数据：按距离选级的代理 BLAS 已经让虚拟网格机位达到 0.052/0.062（目标 0.08），B7 不增加开销，没有留下 Mega Geometry 才能补的度量缺口。结论是替代方案达标，不做。

## 限制

- 代理只装最近 `rayBudget` 棵、`rayDistance` 以内的植物；更远的植物只有补充的太阳阴影。
- 风不动代理，反射里的树不摆动。
- 叶片在命中着色里只有 alpha 测试，没有叶片透光 BSDF（逆光的叶子不透光）；`bleed` 与参考的差别里有这一项。
- 植物的代理每次重填会改变该物种的实例集，TLAS 重建在游戏线程上；B7 里游戏线程 p50 与旧行为持平，p99 约 24 ms（两种行为相同）。
- 虚拟网格的代理仍有几何差（最近一级 13 万面对 26 万面）；`rayCullBack` 的代价是代理背面不可见，射线从内部起点（在代理里面的相机）看不到它。

## 黄金图

跑了所有可能受影响的项目：`31-virtual-geometry` 0.0003、`ai-game` 0.0140、`08-sponza` 0.0114、`10-city` 0.0115、`32-hybrid` 0.0599（≤ 0.09）、`34-path-tracing` 0.0132、`13-point-lights` 0.0194、`33-rt-reflections` 0.0000、`43-village` 0.00001、`46-quality` ≤ 0.0013，均在容差内。两项因植被绕序修正（树变亮，旧图偏暗）超限，已用 `--update-golden` 重新生成：**`examples/40-terrain`**（FLIP 0.2765 > 0.03）、**`demos/open-world`**（default 0.3397、raster 0.3456、hybrid 0.3397、pt 0.3429，限 0.03 到 0.05）。没有动 `hero-combat`、`35-materials`、`36-character`、`b6-characters`。

## 复现

```
python tools/nova_tools/quality_suite.py --scene foliage --modes hybrid            # 之后
python tools/nova_tools/quality_suite.py --scene foliage --modes hybrid --flags old # 旧行为
python tools/nova_tools/quality_suite.py --scene foliage --make-reference           # 重新生成参考
python tools/nova.py bench bench/scenes/b7-world runs=3 frames=300 mode=hybrid view=notrace   # B7 旧行为
```

**对账（2026-12-08，最终状态）**：mirror 0.0455 → 0.0510、rock 0.0519 → 0.0487、rock2 0.0621 → 0.0524（lamp 0.0390、bleed 0.0528、dapple 0.0350 不变），均值 0.0465，全部 ≤ 0.08；pt 0.0427/0.0367/0.0515/0.0364/0.0407/0.0527。原因：mirror（镜面水池）、rock、rock2（镜面墙）是 Q11 的焦散投射体，参考追踪器与混合现在都有焦散光，而这三张参考图是 Q11 之前出的，对旧参考混合 mirror 0.0945、rock 0.0594、rock2 0.1210；加 `-nocaustic` 视图标志（新）关焦散后对旧参考恰好回到 0.0455/0.0514/0.0621，确认不是植被代理的回归。三张参考在当前状态下重出（新参考里镜面墙把太阳反射成地面上的亮矩形，岩石在其中有投影，没有噪点）。GPU（ms）3.6/4.5/4.0/3.5/4.4/5.6 → 4.0/4.7/4.1/3.7/4.8/6.1，焦散在这三个机位上占 0.1–0.4 ms。
