# vgeo：虚拟化几何与流送（lib/nova/render/vgeo.ts、lib/nova/scene/virtualmesh.ts、engine/asset/src/vgeo_*.cpp）

`VirtualGeometry` 是一个 `.nvg` 容器（一批网格，每个网格是一个簇 LOD 的 DAG），`VirtualMesh` 是它的实例（和 `InstancedMesh` 一样可以带多个矩阵）。渲染器把虚拟网格画进和普通网格同一张可见度缓冲（`rg32uint`，x 的最高位为 1 表示虚拟几何），材质解算（`resolve.slang`）读回三角形的三个顶点，所以光照、后处理、DLSS 与普通网格一致。示例：`examples/31-virtual-geometry`；基准：`bench/scenes/b3-geometry`、`world-stream`、`vram-pressure`、`stream-bench`。

```ts
const geometry = VirtualGeometry.bake(".nova/vg/rocks.nvg", [{ kind: "rock", seed: 1, triangles: 1_000_000 }]);   // 程序化；按有序输入与压缩选择复用，实际路径读 geometry.path
scene.add(new VirtualMesh(geometry, 0, new MeshStandardMaterial(), 100));                                          // 100 个实例
```

## 容器（NVG1）

`header(256 B) | 页数据（每页从 4 KB 边界开始）| 表`。表：`VgMesh`（80 B）、`VgCluster`（64 B）、`children`（uint32）、`VgPageEntry`（24 B：文件偏移、存储字节、原始字节、编码 0 原样/1 GDeflate）。页 128 KB，同一个簇组的输入簇一定在同一页（流送单位和遍历单位一致），粗的层级在前，每个网格最前面的 2 页常驻（`pinnedPages`）。基础顶点 20 B（float3 位置、snorm16×2 八面体法线、half2 uv），三角形索引每个 3 B，簇 ≤ 128 三角形 / ≤ 128 顶点。不含扩展属性时历史测量约 27–36 B/三角形（含所有 LOD 层级，GDeflate 后约 1.5 倍压缩）。

## 烘焙（ADR 0011：自己的 DAG 构建器）

1. `meshopt_buildMeshletsSpatial` 把网格切成簇（最少 64 三角形）。
2. 每一层：`meshopt_partitionClusters` 把相邻的约 4 个簇分成一组；合并组内三角形，`meshopt_simplifyWithAttributes`（Sparse | ErrorAbsolute | LockBorder）简化到 50%，再切成簇。组的误差 = max(简化误差, 子簇误差)，保证沿 DAG 向上单调；组的包围球 = 输入簇球的合并，同样单调。简化卡住（边界锁死）时退到 `meshopt_simplifySloppy`，仍卡住就合并成一个不锁边界的组（强制）。
3. 每个簇记录**产生它的组**的 `lodError`/`lodSphere` 和 `children`（这个组消耗的输入簇）；组的第一个输出簇带 `FirstOutput` 标志（只有它负责展开）。叶子簇误差为 0。
4. 页按层级从粗到细装填，输入簇同页。多线程（每个网格一个任务，按请求顺序写入文件）；约 4 M 三角形/秒（8 线程，含 GDeflate 压缩）。

## 运行时每帧

```
update（CPU）  打包实例 → 读上一次的反馈 → 开始/完成页加载 → 写页表
beginFrame → seed（视锥测试，根簇入队） → 逐层 { prepare, traverse(indirect) } → finish
第 1 遍：用上一帧的深度金字塔测试遮挡，被挡的节点进 deferred 队列；mesh shader 光栅（每个 group 一个簇）
→ 用刚画出的深度重建金字塔
第 2 遍：从 deferred 队列重新遍历，对新金字塔测试，之前误判的画出来；mesh shader 光栅
→ 再建一次金字塔（给下一帧）
```

- **遍历**：到达的簇 C，按产生它的组的屏幕误差判断：`lodError × scale × proj[1][1] × 高/2 ÷ 到球最近点的距离` ≤ `errorPixels`（默认 1 像素）就画 C，否则把组的输入簇入队（只经第一个输出簇，每个组只展开一次）。输入簇所在页不在内存里时不细分，画当前的粗簇，并把"想要这一页"和误差写进反馈缓冲。
- **反馈**：每页 2 个 uint（最近绘制帧、想要它的最大像素误差），约 2 帧后读回；JS 按误差排序开始加载（每帧 ≤ 32 页、同时在途 ≤ 64 页（再多时 DirectStorage 的 GPU 解压会抢走渲染的时间，原生 1440p 下页池重建后曾造成设备超时；见踩坑 54）），空闲槽不够时淘汰 `evictAfterFrames`（8）帧没用过的页（最老的、同龄取更细的），先清页表项再覆盖。
- **队列**：三段 uint2（A、B、deferred），容量各 2²¹；`visible` 2²¹ 个簇；溢出只置 `stats.overflow`。
- **光栅**：mesh shader 128 线程，一个 group 一个簇，顶点/三角形直接从页池读；背面剔除在像素着色器里（和普通可见度 pass 一致）；mesh shader 管线没有隐式的 `SV_PrimitiveID`，要由 mesh shader 作为图元属性写出。
- **深度金字塔**（`vg_hzb.slang`）：半分辨率起，每个纹素是 2×2 里**最远**的深度（反向 z 取最小）；簇组球投影成屏幕矩形，选能用 ≤ 2×2 纹素覆盖的层级，球最近点比这些纹素都远就是被遮挡。
- **解算**：`EnvData.virtualGeometry`（第 19 个字）指向 5 个字的表（簇、页表、页池、可见表、实例），`resolve.slang` 里 `vgFetchTriangle` 取三角形。优先用作者切线，缺失时用屏幕空间导数构造（`handed = 0`）。

## 页流送与显存

- 默认后端 **DirectStorage**（`dstorage.dll` 在 exe 旁，运行时加载；没有就退回 CPU）：每个请求直接把一页（GDeflate 由 DirectStorage 在 GPU 上解压）写进页池缓冲，批次用围栏确认完成，再按独立状态槽判断成败。页池缓冲带 `BufferUsage.Streaming`：它在两个命令列表之间停在 COMMON 状态，DirectStorage 才能写。CPU 后端：两个工作线程读文件解压，`vgPollResults` 在脚本线程把成功页录成 `CmdWriteBuffer`，不上传短读或解压失败的数据。`settings.backend` 可选 `"auto" | "directstorage" | "cpu"`；DirectStorage 报错的批次逐页用 CPU 重读同一数据；最终失败不上页表。立即复用刚绘制的粗页槽时使用按图形命令排序的上传。
- 吞吐（`bench/scenes/stream-bench`）：GDeflate 容器，1.5 GB 解压数据，DirectStorage 约 9 GB/s，CPU 路径（4 线程）约 0.7 GB/s。
- **页池大小**：`settings.poolMB`，0（默认）= 显存预算 − 当前使用 − 1 GB 余量，最多 4 GB − 128 KB（32767 页，着色器里用 32 位地址）和容器大小。
- **显存预算管理器**（`renderer.vramBudget`，nova.json `render.vramBudget`，0 = OS 允许的 80%）：每 16 帧查询 DXGI；预算用于初始自动定页池；运行中超出只报告，不因压力主动缩池、降低分辨率或改变 LOD。可比测试应固定页池大小并记录驻留情况。`renderer.videoMemory` 是最近一次的读数。

## 限制（ADR 0011）

- 虚拟网格的簇页本身**不进 TLAS 和阴影贴图**；完整源的前向与投影用途见下。非前向网格在混合和路径追踪模式经 `VirtualMesh.rayProxies()` 的代理进入光追（`rayOnly`，三级细节 2048/16384/131072 个三角形，每个实例按视角大小选一级，ADR 0031），光追阴影/反射看到的是代理（`bake` 和 `bakeMeshes` 的容器都有；见 `render.md` 的「虚拟网格代理」）；参考追踪器追完整的源网格。封闭单面不透明代理的射线剔除背面（`Mesh.rayCullBack`，见 `render.md`），避免代理与绘制表面的几何差造成自阴影麻点。B3 只用直接光和环境光。
- 同一渲染器的光栅页池只能绑定一个 `VirtualGeometry` 容器（`NV-RENDER-0003`）。reference 在完整源入队后清空本帧光栅列表，允许多个源；不分配、切换或轮询光栅池。此前已启动的读取由后续光栅更新或释放处理。光栅列表变空使旧实例签名、历史变换和遮挡状态失效，不驱逐已驻留的页。
- 运动矢量：渲染器保留每个虚拟网格上一次打包时的实例世界矩阵（`lastWorlds`），打包时写进 `InstanceData.prevWorld`，所以运动的实例有自己的运动矢量（DLSS/TAA 不再拖影）；运动停下后再打包一次让上一帧矩阵等于当前矩阵。网格实例数变了或新出现的实例没有历史，上一帧 = 当前。簇本身的形状不变（没有形变），所以只用矩阵。
- 实例每次变化整体重新打包（几千个实例可以忽略；`WorldPartition` 每帧最多加载一个步骤）。
- 没有软光栅：一个簇的三角形 ≥ 约 8 像素时 mesh shader 足够，B3 在 1440p DLSS 上超目标很多，没有必要（见 ADR 0011）。

## v3.10 光追属性

通过 VirtualGeometry.bakeMeshes 在本会话烘焙的网格，完整 reference 源和简化光追代理保留 UV0、UV1、顶点色、切线以及项目自定义逐顶点数据。数据在 bakeMeshes 时快照，保留数组类型、分量数与 normalized 标记。混合批次按网格保留已有法线，确实缺少法线时计算。输入属性顶点数与位置不符会提前报错。

简化器输出的 sourceVertices 为每个紧凑顶点的原始 uint32 编号。公共 native.vgSimplifyMesh 的 part 可以选择该数据，旧的 positions、normals 与 indices 仍有效。相同位置的独立顶点不会通过空间查找合并属性。映射保证来源身份，简化的几何与材质外观仍需项目实测。

该能力不更改 NVG1 磁盘格式。当时的版本 1 光栅顶点仍仅含 UV0，从文件直接 open 后也没有原始属性快照。详见 ADR 0113。

## v3.10.2 光追更新

每个简化层、单级代理和完整源独立同步实例变换。三角形预算、视角阈值、容器或网格编号变更使对应缓存失效。需要追踪却缺少来源，或者简化结果为空时，渲染器返回 NV-RENDER-0003，不再无声漏掉几何。文件直接 open 的纯光栅使用不变。见 [ADR 0115](../decisions/0115-ray-proxy-updates.md)。

## v3.10.3 烘焙身份与属性

缓存名中的 vg3 是生成规则版本，不是磁盘格式版本。两类烘焙都从返回值取得真实路径，旧文件可按原路径直接打开但不用于新烘焙请求的自动命中。过程网格按种类、种子、三角形目标和顺序区分。项目网格按各光栅数据流及每个网格的顶点、索引分界区分。压缩选择参与，线程数不参与。NVG1 版本 1 仍为每顶点 20 字节，法线和 UV0 按网格保留。half2 舍入修复见 [ADR 0116](../decisions/0116-virtual-bake-identity.md)。

## v3.12 页失败与容量

当前提交的网格决定必需粗页集合，旧网格不会永久锁槽。集合超过实际容量时整次拒绝而非静默漏绘。非阻塞模式的在途槽待完成后可再用；阻塞模式先收取已有结果。单个容器只有一条完成队列，旧轮询与新逐页结果接口不可分别交给两个消费者。渲染器丢弃坏页，成功页照常计数，更新统计后才抛出首个错误。详见 [ADR 0118](../decisions/0118-virtual-page-delivery.md)。

## v3.13 可选流（NVG1 版本 2）

文件头魔数、页容量、簇表尺寸与基础顶点寻址不变。扩展文件头的 version 为 2；旧 reader 不会将新布局当成 1。簇记录偏移 60 字节处为掩码；0 代表无额外数据，1、2、4 分别表示 UV1、线性 RGBA、切线 xyzw。三角形索引尾端补齐到 4 字节后按顶点紧密交错存放，顺序为上述掩码顺序，只存存在的字段，分量 float32。各网格可以不同，额外成本每顶点 0–40 字节。旧版和新版可分别打开，缓存在有扩展时才增加布局与值。`vgBakeMeshes` 继续用于原布局。

`NOVA_VG_MATERIAL_STREAMS` 属于公开材质变体集合。可见性管线只在存在裁切材质时需要材料表和 UV 插值；常规绘制不读取透明度。解算和虚拟纹理反馈用同一簇寻址。普通几何可见性、阴影贴图绘制和虚拟几何可见性共用 `matPassesCutout`，当时未增加虚拟阴影投射支持。详见 [ADR 0120](../decisions/0120-virtual-material-streams.md)。

## v3.17 前向和太阳阴影

用有源容器的完整索引几何绘制透明实例、项目材质与光栅折射，走原有前向列表，按实例排序；不再同时写入不透明可见度。`reference` 使用同一真实几何但不画前向遍。可玩模式下显式投影的非前向网格需要阴影图时提供额外的仅投影角色，保持原有簇页主绘制。hybrid/pt 已有代理时不重复入 TLAS，也不重复登记发光几何和焦散；没有前向或雾接收者且使用太阳光追时无需额外完整投影源。`castShadow` 是可玩模式投影控制，不是离线实体消隐。内存、排序与缺源限制见 [ADR 0130](../decisions/0130-virtual-forward-and-shadow.md)。
