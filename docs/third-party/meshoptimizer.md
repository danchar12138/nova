<!-- nova-third-party: row="meshoptimizer" version="v1.3" -->
# meshoptimizer（簇划分、簇分组、网格简化、顶点缓存重排）

| 项 | 内容 |
|---|---|
| 版本 | v1.3 (a225a577)，与 `third_party/VERSIONS.md` 一致；`third_party/meshoptimizer/src/meshoptimizer.h` 里 `MESHOPTIMIZER_VERSION 1030 /* 1.3 */` |
| 锁定位置 | git 子模块 `third_party/meshoptimizer`；`third_party/VERSIONS.md` 的 "meshoptimizer" 行（引入阶段 P8，ADR 0011） |
| 本文依据 | `third_party/meshoptimizer/src/meshoptimizer.h`（简化选项枚举、`buildMeshletsSpatial`、`partitionClusters`、`simplifyWithAttributes`、`simplifySloppy` 的头文件注释）、`third_party/meshoptimizer/README.md`、`third_party/CMakeLists.txt`；`engine/asset/src/vgeo_build.cpp`、`engine/asset/include/nova/asset/vgeo.h`、`engine/asset/src/cook_gltf.cpp`、`engine/asset/CMakeLists.txt`、`engine/script/src/api_vgeo.cpp`、`lib/nova/scene/virtualmesh.ts` |
| 许可 | MIT（`third_party/meshoptimizer/LICENSE.md`） |
| 引擎里的位置 | `engine/asset`（`nova_asset` 私有链接 `nova_meshopt`）：`vgeo_build.cpp`（虚拟几何 DAG）、`cook_gltf.cpp`（glTF 顶点缓存重排）。`nova_meshopt` 由 `third_party/CMakeLists.txt` 直接编译 `meshoptimizer/src/*.cpp`，MSVC 下 `/w` |

## 它在 nova 里做什么

1. **虚拟几何烘焙**（ADR 0011、[vgeo.md](../architecture/vgeo.md)）：把网格切成 ≤128 三角形/≤128 顶点的簇，逐层把约 4 个相邻簇分组、合并后简化到 50%、再切簇，形成簇 LOD 的 DAG。
2. **glTF 烘焙重排**（[asset.md](../architecture/asset.md)）：`optimizeVertexCache`、`optimizeOverdraw`、`optimizeVertexFetchRemap` + `remapIndexBuffer/remapVertexBuffer`。
3. **光追代理网格**：`simplifyForProxy` 把自带网格简化成几千个三角形给光线追踪用（ADR 0019 "`VirtualGeometry.bakeMeshes`（…射线代理用 meshoptimizer 简化）"）。

**没有集成**：`meshopt_encode*`/`decode*`/`EXT_meshopt_compression`（glTF 里的该扩展按"不支持的扩展"警告，见 asset.md）、`meshopt_buildMeshlets`（旧版）、`meshopt_buildMeshletsFlex`、`meshopt_computeMeshletBounds`、`meshopt_optimizeMeshletLevel`、`meshopt_simplifyPoints`/`simplifyScale`、`gltf/`（gltfpack）、`js/`、`demo/`。

## 引擎怎么接它

调用链：`VirtualGeometry.bake / bakeMeshes`（`lib/nova/scene/virtualmesh.ts`、`lib/nova/render/vgeo.ts`）→ `native.vgBakeProcedural / vgBakeMeshes / vgSimplifyMesh`（`engine/script/src/api_vgeo.cpp`）→ `asset::buildVgMesh / simplifyForProxy`（`engine/asset/src/vgeo_build.cpp`，声明在 `vgeo.h`）→ meshoptimizer。glTF：`nova cook` / `GLTFLoader` → `cookGltf`（`cook_gltf.cpp`）→ meshoptimizer。

`buildVgMesh(const VgSource&)` 的步骤（真实函数名）：

| 步骤 | meshoptimizer 调用 | 参数（nova 取值） |
|---|---|---|
| 切簇 `splitIntoClusters` | `meshopt_buildMeshletsBound` → `meshopt_buildMeshletsSpatial` → 每簇 `meshopt_optimizeMeshlet` | `max_vertices = kVgClusterVertices = 128`，`min_triangles = 64`，`max_triangles = kVgClusterTriangles = 128`，`fill_weight = 0.5`；位置 stride 12 字节 |
| 分组 | `meshopt_partitionClusters` | `target_partition_size = 4`（簇数 > 6 才分组，否则整层一个组）；输入是各簇的顶点索引拼接 + 每簇个数 |
| 简化 | `meshopt_simplifyWithAttributes` | 目标 = 合并后三角形数 ÷ 2（至少 1）；属性 5 个 float（法线 xyz + uv），权重 `{0.4, 0.4, 0.4, 0.1, 0.1}`；`vertex_lock = nullptr`；选项 `meshopt_SimplifySparse | meshopt_SimplifyErrorAbsolute`，分成多个组时再加 `meshopt_SimplifyLockBorder`；`target_error = FLT_MAX` |
| 卡住回退 | `meshopt_simplifySloppy` | 简化后仍 > 90% 三角形（边界锁死）且组内簇数 > 1：用自己计算的"开放边顶点"锁表（只在多组时）调用；结果更小才采用 |
| 强制 | 无 | 整层没有进展（`next.size() >= current.size()`）：撤销，合并成一个不锁边界的组（`forced`），目标三角形不超过 128 |
| 光追代理 `simplifyForProxy` | `meshopt_simplify`（`meshopt_SimplifySparse`，`target_error = FLT_MAX`）；结果 < 3 个索引时用 `meshopt_simplifySloppy` | 目标索引数 = `targetTriangles × 3`；之后只保留用到的顶点 |

误差语义：`ErrorAbsolute` 让 `result_error` 是**绝对距离**（网格单位），`Sparse` 单独使用时误差相对于子集范围（头文件注释），与 `ErrorAbsolute` 同用才是绝对距离；组的 `lodError = max(简化误差, 子簇误差)` 保证沿 DAG 单调（这是遍历按屏幕误差判断的前提）。算法的上层说明见 vgeo.md "烘焙"。

glTF 重排（`cook_gltf.cpp`）：`meshopt_optimizeVertexCache(indices, indices, n, vertexCount)` → 非蒙皮、无形变目标时 `meshopt_optimizeOverdraw(..., threshold = 1.05)` → `meshopt_optimizeVertexFetchRemap` → `meshopt_remapIndexBuffer/remapVertexBuffer`（形变目标增量用同一张重映射表）。`alphaMode: BLEND` 的图元跳过全部重排（透明物体按索引顺序画不排序）。烘焙格式版本因此从 2 升到 3（`hashSourceFiles` 里的注释）。

## 开关与参数

没有 nova.json 或 TS 选项直接控制 meshoptimizer；以下是代码常量（改动会改变烘焙结果，需要升 NVG/NBK 版本或清缓存）：

| 常量 | 位置 | 值 | 效果 |
|---|---|---|---|
| `kVgClusterTriangles` / `kVgClusterVertices` | `vgeo.h` | 128 / 128 | 簇上限；mesh shader 128 线程一个 group 一个簇 |
| `kMinTriangles` | `vgeo_build.cpp` | 64 | 簇下限（`buildMeshletsSpatial` 的 `min_triangles`） |
| `fill_weight` | `splitIntoClusters` | 0.5 | 头文件注释称 0.5 是安全默认值 |
| `target_partition_size` | `buildVgMesh` | 4 | 每组约 4 个簇（结果可到 target + target/3） |
| 简化比 | `buildVgMesh` | 50% | 每层三角形减半 |
| 属性权重 | `attributeWeights` | 0.4×3（法线）、0.1×2（uv） | 简化时保护法线和 uv |
| 层数上限 | `buildVgMesh` | 64 | 超过报 `NV-ASSET-0001` "did not converge" |
| `kVgPageBytes` | `vgeo.h` | 128 KB | 页大小；同一组的输入簇必须同页 |
| overdraw 阈值 | `cook_gltf.cpp` | 1.05 | 允许顶点缓存命中率最多下降 5% 换取 overdraw 优化 |

简化选项（`meshoptimizer.h` 枚举）：`LockBorder`(1) 不动拓扑边界顶点；`Sparse`(2) 输入是网格的稀疏子集时加速；`ErrorAbsolute`(4) 误差用绝对值；`Prune`(8)、`Regularize`(16)、`Permissive`(32)、`RegularizeLight`(64) 在 v1.3 存在，nova 未使用。

## 关键 API 速查

- `meshopt_buildMeshletsBound(index_count, max_vertices, min_triangles)`：缓冲上界必须用 `min_triangles` 而不是 max（头文件注释强调）。`meshopt_Meshlet{vertex_offset, triangle_offset, vertex_count, triangle_count}`。
- `meshopt_buildMeshletsSpatial(...)`：SAH 空间划分，面向光追的簇分布；限制 `max_vertices <= 256`、`max_triangles <= 512`。`meshlet_vertices`、`meshlet_triangles` 缓冲要有 `index_count` 个元素。
- `meshopt_partitionClusters(destination, cluster_indices, total_index_count, cluster_index_counts, cluster_count, positions, vertex_count, stride, target_partition_size)`：返回分区数，`destination[i]` 是簇 i 的分区号；传位置可让不共享顶点的相近簇也被分到一起。
- `meshopt_simplifyWithAttributes`、`meshopt_simplifySloppy(…, vertex_lock, …)`、`meshopt_simplify`：返回输出索引数，`result_error` 为误差。
- `meshopt_optimizeMeshlet(vertices, triangles, tri_count, vert_count)`：簇内局部性重排。
- `meshopt_optimizeVertexCache / optimizeOverdraw / optimizeVertexFetchRemap / remapIndexBuffer / remapVertexBuffer`：glTF 烘焙。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 烘焙报 `NV-ASSET-0001` "the LOD hierarchy did not converge" | 64 层仍有 > 1 个簇（网格退化或边界全锁死） | 检查输入是否退化/大量孤立片；"强制"回退已经会合并成一个组，仍失败时要拆分网格 |
| 相邻簇在 LOD 过渡处出现裂缝 | 组边界没有锁（`LockBorder` 只在 `groupCount > 1` 时加）或强制路径合并了不锁边界的组 | 强制路径是设计内的最后手段（粗层级才用）；看 `levels` 与误差；调 `errorPixels` |
| 独立小碎片的网格 LOD 层级很深/卡住 | 孤立部分的边界全锁死，`simplifyWithAttributes` 一个三角形也减不掉 | 代码会退到 `meshopt_simplifySloppy`；仍需要时可预先合并碎片 |
| 光追代理看起来比原网格少一块 | `simplifyForProxy` 在简化器放弃（< 3 个索引）时用 sloppy，一定能到目标但形状粗 | 调大 `targetTriangles` |
| 蒙皮/形变网格 glTF 烘焙后变形异常 | 重排只改三角形/顶点顺序；关节、权重在顶点 14/15 槽随顶点移动，形变增量用同一张重映射表 | 烘焙格式版本是 3；旧缓存删 `.nova/cache` 重烘（`NV-ASSET-0003`） |
| 透明物体重排后渲染顺序变了 | 透明图元不排序、按索引顺序画 | 引擎已对 `BLEND` 材质的图元跳过重排；新增透明路径时保持这一点 |
| 同一网格两次烘焙文件字节不同 | 多线程烘焙，但写文件按请求顺序（顺序门）；meshoptimizer 本身是确定性的 | 比较网格序号和页表；单个网格内部结果是确定的（未做逐字节全量验证：未验证） |

## 版本相关事实

- v1.3 提供 `meshopt_buildMeshletsSpatial`（面向光追的 SAH 簇划分）和 `meshopt_partitionClusters`（簇分组）；ADR 0011 因此没有引入 nv_cluster_lod_builder。
- v1.3 的 `meshopt_simplifyWithAttributes` 签名含 `vertex_lock`（`unsigned char*`，支持 `meshopt_SimplifyVertex_Protect` 等标记），nova 传 `nullptr` 并只用 `LockBorder`。
- `meshopt_SimplifySparse`（头文件注释：误差相对于子集范围）与 `meshopt_SimplifyErrorAbsolute`（误差为绝对值）同用，是 DAG 里各组误差可比较的前提；升级时两个选项的语义都不能变。
- 用 C++ 模板重载（`T* destination`）的版本在 `meshoptimizer.h` 末尾；nova 传的是 `uint32_t`，`unsigned int` 与 `uint32_t` 等价。

## 升级检查清单

1. 读 `meshoptimizer.h` 中上述函数的头文件注释，对照新旧版本的签名和选项枚举（枚举值是位标志，新增项通常不改旧值）。
2. 簇划分、分组、简化的算法改动会改变烘焙出的 DAG：升级后所有 `.nvg`（NVG1）和 glTF `.nbake` 缓存要重烘；NBK 的格式版本在 `cook_gltf.cpp` `hashSourceFiles` 注释处递增并更新 asset.md。
3. 编译 `engine/asset`（`/W4 /WX`）；`nova_meshopt` 以 `/w` 编译，`src/*.cpp` 的 glob 要覆盖新文件。
4. 跑 `vgeo_tests.cpp`（`tests/unit`）、`examples/31-virtual-geometry` 黄金图（LOD 过渡 FLIP）和 `bench/scenes/b3-geometry`（≥ 160 fps 1440p DLSS 质量，见 ADR 0011）。
5. 检查光追代理（`bakeMeshes` 路径）的三角形数没有显著变化。
6. 更新 `third_party/VERSIONS.md`（版本 + 提交哈希）、写 ADR，同步本文件版本和 marker。
