# 物理（engine/physics，lib/nova/physics.ts）

Jolt Physics 5.7.0 的封装。一个进程一个世界，只在游戏线程使用；脚本通过 `engine/script/api/physics_api.h` 的绑定访问。示例 `examples/19-physics`，演示 `examples/24-third-person`（角色控制器），基准 `bench/scenes/b5-object-stress`。

## 用法

```ts
const physics = new Physics({ autoStep: false });           // 自己在 onFixedUpdate 里 step；默认 true 时世界自己按固定步长走
physics.addBody({ shape: "box", motion: "static", halfExtents: [20, 0.5, 20], position: [0, -0.5, 0] });
const ball = physics.addBody({ shape: "sphere", radius: 0.5, position: [0, 6, 0], restitution: 0.7 });
const hero = physics.addCharacter({ position: [0, 0.05, 0], radius: 0.35, height: 1.7 });
onFixedUpdate((dt) => { hero.move({ velocity: [vx, 0, vz], jumpSpeed }, dt); physics.step(dt); });
const hit = physics.raycast(origin, direction, 100, { layerMask });
```

- 形状：box、sphere、capsule、cylinder、凸包（hull）、三角网格（mesh，只能是静态）。运动类型 static / kinematic / dynamic。约束：fixed、point、hinge、distance、slider。碰撞图层 0–15，`setLayerCollision(a, b, collide)`。
- 事件：`contactEvents: true` 的物体和传感器（`sensor: true`）报告开始/结束，`onContact` 收到；事件按（种类、a、b、点）排序后交给脚本，所以顺序与线程数无关。
- 批量：`addBodies(options, transforms)` 一次创建上万个同形状的刚体（`transforms` 是每个 7 个 float：位置 + 四元数）；`bulkRead(callback)` 读出这一步动过的刚体的位姿（醒着的，加上刚刚睡着的）。
- **角色是物理世界里的一个物体（Jolt 的 CharacterVirtual）**：它有胶囊，射线会打到它。射击、视线、音频遮挡的射线要用 `layerMask` 排除角色所在的图层（`addCharacter({ layer })`），见 fps 模板。
- 限制在 `WorldDesc`：`maxBodies`（默认 65536）、`maxBodyPairs`、`maxContactConstraints`；临时内存按这些上限推出（约每个接触 0.5 KB），超过 4 GB 报 `NV-PHYSICS-0001`。

## 确定性

Jolt 以 `CROSS_PLATFORM_DETERMINISTIC` 编译（无 FMA，浮点按精确模式），固定步长，接触事件排序后交付；`physics.stateHash()` 是所有刚体位姿和速度的哈希。同一场景、同一输入、同一步长，任意线程数下哈希一致（示例 19 的测试用 1 个和多个线程都验证了）。第三人称演示用 1 万帧随机输入回放跑 3 次，每帧哈希逐帧一致（P6-2）。**不要在步进之间改变创建物体的顺序**：物体的内部顺序就是创建顺序。

## 性能

**费用随“醒着的刚体数”增长，不随总数。** Jolt 把静止的物体放进睡眠，睡眠的物体几乎不花时间。参考机（30 个硬件线程）上的实测（盒子堆，每步）：

| 醒着的刚体 | 物理每步 |
|---|---|
| 1,500 | 1.0 ms |
| 5,000 | 1.2–1.6 ms |
| 12,500（整堆塌落） | 约 10 ms |
| 25,000 | 30–60 ms |
| 50,000（整堆塌落） | 250 ms 以上 |

线程从 4 增到 28，每步只从约 15 ms 降到约 10 ms（12,500 个盒子的塌落）：碰撞和约束求解的并行度有限。注意：**整个堆是一个连通的“岛”**，岛里任何一个物体被碰到，整个岛都会醒来，所以 B5 把盒子摆成互不接触的列，一个炮弹只唤醒它附近的几列。

B5（PLAN §11.1）的 5 万个刚体不会全部醒着：场景是 5 万个盒子在地面上睡着，炮弹不断打醒其中的几千个，游戏线程中位数 6.3–6.6 ms（目标 ≤ 8 ms）。“5 万个刚体同时塌落”需要几百毫秒，这个量级只能靠更多的睡眠、更简单的形状或把模拟拆成多个世界来解决，不在 P6 范围内。

TS 一侧的成本：`bulkRead` 每个动过的刚体一次回调（5 千个约 0.4–1.5 ms）；把位姿写进 `InstancedMesh` 时对每个改过的实例调用 `addUpdateRange(i)`，渲染器就只重新打包和上传这些实例（见 render.md）。

## 调试可视化

`new DebugView(renderer)`：`physics(world, center, radius)` 画碰撞形状线框（来自 `physics.debugLines`），最后 `debug.render(camera, ui.texture)`。线框用 Jolt 的调试渲染器生成，所有配置都编进去。
