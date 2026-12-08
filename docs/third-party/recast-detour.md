<!-- nova-third-party: row="Recast & Detour" version="v1.6.0" -->
# Recast & Detour（导航网格烘焙、寻路查询、群体避让）

| 项 | 内容 |
|---|---|
| 版本 | v1.6.0 (6dc1667f580357e8a2154c28b7867bea7e8ad3a7)，与 `third_party/VERSIONS.md` 一致；`third_party/recast/CMakeLists.txt` 里 `LIB_VERSION 1.6.0` |
| 锁定位置 | git 子模块 `third_party/recast`；`third_party/VERSIONS.md` 的 "Recast & Detour" 行（引入阶段 P6，ADR 0009） |
| 本文依据 | `third_party/CMakeLists.txt`（recast 段）、`third_party/recast/Recast/Include/Recast.h`、`Detour/Include/DetourNavMesh.h`、`DetourCrowd/Include/DetourCrowd.h`、`third_party/recast/CHANGELOG.md`（1.6.0 一节）；`engine/nav/include/nova/nav/nav.h`、`engine/nav/src/nav.cpp`、`engine/script/api/nav_api.h`、`engine/script/src/api_nav.cpp`、`lib/nova/nav.ts` |
| 许可 | zlib（`third_party/recast/License.txt`） |
| 引擎里的位置 | `engine/nav`（`nova_nav` 静态库，私有链接 `nova_recast`）；`nova_recast` 由 `third_party/CMakeLists.txt` 直接编译 `Recast/Source`、`Detour/Source`、`DetourCrowd/Source` 的全部 `.cpp`（不用上游 CMake） |

## 它在 nova 里做什么

把世界空间的三角形汤烘焙成分块（tiled）导航网格，提供寻路、最近点、沿网格射线、随机点查询，以及 DetourCrowd 群体（本地避让 + 分离）。设计文档：[docs/architecture/nav.md](../architecture/nav.md)，[ADR 0009](../decisions/0009-p6-gameplay.md)。

**没有集成**：`DetourTileCache`（子模块里有 `DetourTileCache/` 但不在 CMake 的 glob 里，不会被编译；动态障碍 `NavMesh.addObstacle` 已用「烘焙时标记不可走区域 + 重烘焙受影响的块」实现，没用 TileCache）、`DebugUtils`（调试线框是 `Nav::debugLines` 自己遍历多边形画的）、`RecastDemo`、多区域类型的过滤器（只有一种可走标志）、多个 `dtQueryFilter` 类型（群体只用 `getFilter(0)`）、障碍避让参数集（`obstacleAvoidanceType = 0`）、`Convex volume`/区域标记。门的开关靠 `NavMesh.rebuild` 或 `addObstacle/removeObstacle` 重烘焙受影响的块，不靠 TileCache。

## 引擎怎么接它

调用链：`NavMesh.build / Crowd`（`lib/nova/nav.ts`）→ `native.navBuild / navFindPath / navCrowd*`（`engine/script/api/nav_api.h` 声明，`engine/script/src/api_nav.cpp` 实现）→ `nova::nav::Nav`（`nav.h`）→ Recast/Detour/DetourCrowd。

| 层 | 真实名称 |
|---|---|
| TS | `collectTriangles`、`NavMesh.build/fromObjects/rebuild/findPath/nearest/raycast/randomPoint/debugLines/dispose`、`Crowd.addAgent/removeAgent/setTarget/setVelocity/stop/update/agent/forEachAgent/stateHash/dispose` |
| 引擎 | `Nav::build/destroy/rebuild/findPath/nearestPoint/raycast/randomPoint/debugLines/createCrowd/addAgent/setAgentTarget/setAgentVelocity/stopAgent/updateCrowd/agentState/readAgents/crowdHash` |
| 烘焙内部 | `Impl::bakeTile`（一个块的完整 Recast 流水线）、`Impl::installTile`（`removeTile` + `addTile(DT_TILE_FREE_DATA)`） |

烘焙流水线（`bakeTile`，顺序与上游示例一致）：`rcCreateHeightfield` → `rcMarkWalkableTriangles` → `rcRasterizeTriangles` → `rcFilterLowHangingWalkableObstacles` → `rcFilterLedgeSpans` → `rcFilterWalkableLowHeightSpans` → `rcBuildCompactHeightfield` → `rcErodeWalkableArea` → `rcBuildDistanceField` → `rcBuildRegions`（分水岭）→ `rcBuildContours` → `rcBuildPolyMesh` → `rcBuildPolyMeshDetail` → `dtCreateNavMeshData`（`buildBvTree = true`）。

- **并行**：`Nav::build` 开 `hardware_concurrency()`（不超过块数）个 `std::thread` 并行烘焙所有块，之后**按块序号串行** `addTile`，所以多边形引用与线程数无关。
- **句柄**：导航网格和群体各一个递增 id（从 1 开始）；销毁后再用报 `NV-HANDLE-0001`。`destroy(mesh)` 会同时销毁它的所有群体。
- **查询**：`findPath` 用 `findNearestPoly`（`extents`，TS 默认 `[2,4,2]`）吸附起终点 → `dtNavMeshQuery::findPath`（最多 256 个多边形，`kMaxPath`）→ `findStraightPath`；终点不可达时 `partial = true`，终点取路径末多边形上的最近点。`randomPoint` 用调用方传入的三个 `[0,1)` 数，经 `findRandomPoint` 的随机回调消费，所以可重复。
- **群体**：`dtCrowd::init(maxAgents, maxAgentRadius, navmesh)`；`update(dt, nullptr)`。`Crowd.update` 每个固定步调用一次。

## 开关与参数

`NavBuildDesc`（`nav.h`；TS 里是 `NavOptions` = 除 `vertices/indices`）：

| 字段 | 默认 | 效果与校验 |
|---|---|---|
| `agentRadius` | 0.4 m | `walkableRadius = ceil(r / cellSize)` 个体素；应比角色胶囊半径略大，贴墙才不卡；≥ 0 |
| `agentHeight` | 1.8 m | `walkableHeight = ceil(h / cellHeight)`；必须 > 0 |
| `agentMaxClimb` | 0.4 m | `walkableClimb = floor(c / cellHeight)`：最高台阶 |
| `agentMaxSlope` | 45° | `rcMarkWalkableTriangles` 的坡度阈值 |
| `cellSize` / `cellHeight` | 0.3 / 0.2 m | 体素大小（xz / y），均须 ≥ 0.02；越小越准越慢 |
| `tileSize` | 64 体素 | 块边长，须 16..512；块总数超过 65536 报错（"raise cellSize or tileSize"） |
| `offMeshLinks` | 空 | 每条 7 个 float：起点 xyz、终点 xyz、半径；双向（`conDir = 1`）；归入**起点所在**的块 |

固定在代码里（不可从 TS 改）：`maxEdgeLen = 12 m / cellSize`、`maxSimplificationError = 1.3`、`minRegionArea = 8²`、`mergeRegionArea = 20²`、`maxVertsPerPoly = 6`、`borderSize = walkableRadius + 3`、`detailSampleDist = 6 × cellSize`、`detailSampleMaxError = cellHeight`；包围盒 y 方向上下各扩 0.5 m、上方再加 `agentHeight`；区域/标志：地面 `kAreaGround = 1`，离网连接 `kAreaLink = 2`，可走标志 `kFlagWalk = 1`（过滤器只含该标志）。

群体（`addAgent` 的 `CrowdAgentDesc`）：`radius` 0.4、`height` 1.8、`maxSpeed` 3.5 m/s、`maxAcceleration` 8 m/s²、`separationWeight` 2.0；引擎派生 `collisionQueryRange = 12 × radius`、`pathOptimizationRange = 30 × radius`，`updateFlags = ANTICIPATE_TURNS | OPTIMIZE_VIS | OPTIMIZE_TOPO | OBSTACLE_AVOIDANCE | SEPARATION`。`Crowd` 构造默认 `maxAgents = 128`（1..4096）、`maxAgentRadius = 0.6`（必须 > 0）。`setTarget` 把目标吸附到网格上方 ±4 m、水平 ±2 m 的范围内（`ext = {2,4,2}`），超出抛 `NV-NAV-0001`。

## 关键 API 速查

- `rcConfig`、`rcCalcBounds/rcCalcGridSize`、各 `rcBuild*`/`rcFilter*`：`third_party/recast/Recast/Include/Recast.h`。`RC_WALKABLE_AREA = 63`；引擎把它改写成 `kAreaGround`。
- `dtNavMeshParams`（`orig/tileWidth/tileHeight/maxTiles/maxPolys`）、`dtCreateNavMeshData(dtNavMeshCreateParams*)`、`dtNavMesh::addTile/removeTile/getTileRefAt`：`Detour/Include/DetourNavMesh.h`、`DetourNavMeshBuilder.h`。`maxTiles = 2^tileBits`（≤ 2^14），`maxPolys = 2^(22 - tileBits)`：块多则每块可容纳的多边形少，`DT_NAVMESH_VERSION = 7`。
- `dtNavMeshQuery::findNearestPoly/findPath/findStraightPath/raycast/findRandomPoint/closestPointOnPoly`，`init(mesh, 4096)`（节点池 4096）：`DetourNavMeshQuery.h`。
- `dtCrowd::init/addAgent/removeAgent/requestMoveTarget/requestMoveVelocity/resetMoveTarget/update/getAgent/getAgentCount`、`dtCrowdAgentParams`、`DT_CROWD_*` 标志、`DT_CROWDAGENT_TARGET_*`：`DetourCrowd/Include/DetourCrowd.h`。
- `Crowd.setVelocity`（后加）：TS `Crowd.setVelocity` → `navCrowdSetVelocity` → `Nav::setAgentVelocity` → `dtCrowd::requestMoveVelocity`，并清掉引擎侧记录的目标；状态里 `target` 为 `"velocity"`。
- `agentState().target`：`none | moving | waiting | arrived | failed | velocity`；`arrived` 是引擎自己的判断（水平距目标 < max(0.5, 1.2 × radius) 且速度 < 0.3），不是 Detour 的状态。
- `Nav::readAgents` 记录格式：32 字节 = u32 agent、position xyz、velocity xyz、u32 flags（bit0 激活、bit1 在移动）。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 怎么办 |
|---|---|---|
| `NV-NAV-0001` "no walkable area was found" | 三角形绕序错误（应从上方看逆时针）、代理比通道大、坡度限制太严 | 检查法线朝上；减小 `agentRadius`；放宽 `agentMaxSlope`；用 `debugLines` 看 |
| `setTarget` 抛 `NV-NAV-0001` "more than 2 m from the navigation mesh" | 玩家跳上物体或掉出边缘（pitfalls 第 38 条） | 先 `nav.nearest(pos)`，再设目标；为 null 时跳过 |
| 敌人穿不过门或绕远路 | 门关闭后没有重烘焙，或烘焙时门的几何仍在 | `nav.rebuild(geometry, min, max)`：只烘焙包围盒覆盖的块再外扩 1 块（示例 20：16 块里只重烘几块）；传**新的完整几何** |
| 敌人不会推开刚体、被动态物体挡住不绕 | 群体只认导航网格，不知道物理世界 | 设计上如此（nav.md）；需要避让动态物体时在脚本里改目标或用 `setVelocity` |
| 击退/冲刺中的代理回到旧路线 | `setTarget` 设的目标会被 `setVelocity` 清除，反之亦然 | 击退后每步衰减速度，结束时再 `setTarget`；`stop` 停下 |
| 多次运行群体状态哈希不同 | 随机点用了非种子随机、增删代理顺序不同、`dt` 不固定 | `randomPoint(random.next)`；固定步长 `crowd.update(time.fixedDelta)`；用 `crowd.stateHash()` 注册 `registerState("crowd", ...)` |
| 烘焙很慢或块数超限 | `cellSize` 太小、场景太大 | 调大 `cellSize`/`tileSize`；块数 > 65536 直接报错 |

## 版本相关事实

- v1.6.0（2023-05-21）：加入 CMake 构建、`dtTileCache` 的 AABB/OBB 障碍和分时更新、带距离的 `findNearestPoly` 变体、`getPathFromDijkstraSearch` 等（`CHANGELOG.md`）。nova 没有用任何这些新增项，也没有用 TileCache。
- `dtCrowd::requestMoveVelocity` 在 v1.6.0 的 `DetourCrowd.h` 中存在，对应 `DT_CROWDAGENT_TARGET_VELOCITY`；nova 在 1.0 后（ADR 0019）才暴露为 `Crowd.setVelocity`。
- 浮点：Recast 用 `float`，烘焙结果在同一编译器/同一构建下与线程数无关（块序号串行装入）；跨编译器一致性未验证。
- 库里 `DT_VERTS_PER_POLYGON = 6`，`maxVertsPerPoly` 不能大于它。

## 升级检查清单

1. 读新旧版本之间的 `CHANGELOG.md`；特别看 `rcConfig`、`dtNavMeshCreateParams`、`dtCrowdAgentParams` 字段增删（`bakeTile` 用聚合初始化 `rcConfig cfg{}` 并逐个赋值）。
2. 确认 `third_party/CMakeLists.txt` 的 glob 路径（`Recast/Source`、`Detour/Source`、`DetourCrowd/Source`）和 include 路径未变（新版若拆目录要同步）。
3. 更新子模块与 `third_party/VERSIONS.md`（版本 + 提交哈希），写 ADR。
4. 编译 `engine/nav`（`/W4 /WX`）；跑示例 20（路径、门重烘焙、离网连接、群体）和 `templates/third-person` 的敌人追击。
5. 比较 `crowd.stateHash()`：升级前后哈希可能变化（算法细节改动），黄金回放需重录；单版本内多次运行必须一致。
6. 同步本文件版本号、marker 和 [nav.md](../architecture/nav.md)。
