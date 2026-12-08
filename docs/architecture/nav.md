# 导航（engine/nav，lib/nova/nav.ts）

Recast / Detour / DetourCrowd 1.6.0。示例 `examples/20-navigation`（路径、门的局部重烘焙、离网连接、群体），演示 `examples/24-third-person`（敌人追击）。

```ts
const nav = NavMesh.build(triangles, { agentRadius: 0.4, agentHeight: 1.7, cellSize: 0.25 });   // triangles: { vertices: number[], indices: number[] }
const path = nav.findPath(start, end);                       // { found, partial, length, points }
const crowd = new Crowd(nav, { maxAgents: 64 });
const id = crowd.addAgent({ position, maxSpeed: 3, radius: 0.4 });
crowd.setTarget(id, target);                                  // 每步 crowd.update(dt)；crowd.agent(id).position
```

- **从什么烘焙**：任意三角形汤。`collectTriangles(objects)` 从场景物体收集；也可以像模板那样从同一份关卡数据生成。物理的静态物体和导航网格应来自同一份数据。
- **动态障碍**：`nav.addObstacle({shape:"box"|"cylinder", ...})` 返回 id，`removeObstacle(id)` 移除。实现是烘焙时在压缩高度场上、侵蚀之前把障碍体积标成不可走（`rcMarkConvexPolyArea`/`rcMarkCylinderArea`，所以自动带上代理半径），并立即同步重烘焙障碍外接圆（加烘焙边界）覆盖的块；障碍按 id 有序存放，结果确定。群体靠 Detour 自己的路径校验重规划。**不是** `DetourTileCache`：那条路径要改成高度场层分块并带压缩器，改动大，见 known-gaps。
- **分块**：默认每块 64×64 体素，所有块在所有 CPU 核上并行烘焙，再按块序号串行加入，所以结果与线程数无关。`nav.rebuild(geometry, min, max)` 只重新烘焙包围盒覆盖的块（关门的例子里 16 块中只重烘焙几块），返回烘焙的块数。
- **查询**：`findPath`、`nearest`、`raycast`（沿网格的视线）、`randomPoint(next)`（传入 `random.next` 以保持确定性）。离网连接：`offMeshLinks: [x0,y0,z0, x1,y1,z1, radius, ...]`。
- **群体**：DetourCrowd，`crowd.stateHash()` 参与确定性检查（`registerState("crowd", ...)`）。群体代理不会自己知道物理世界里的障碍：移动由导航网格约束，所以敌人不会穿墙，但不会推开动态刚体。
- **调试**：`DebugView.nav(mesh)` 画网格。
- 代理半径、高度、爬坡决定网格的可走范围；`agentRadius` 比角色胶囊略大一点，墙边才不会卡住。
