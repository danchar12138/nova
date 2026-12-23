# 物理（engine/physics，lib/nova/physics.ts）

Jolt Physics 5.7.0 的封装。一个进程一个世界，只在游戏线程使用；脚本通过 `engine/script/api/physics_api.h` 的绑定访问。

`Physics.addCharacter({object})` 默认从节点世界位置读取脚底，显式 `position` 会立即同步。胶囊尺寸、移动速度和传送位置使用世界空间的米和秒。`move` 和 `teleport` 把结果转换回节点父空间，保留局部朝向与缩放。父变换须可逆，节点启用 `matrixAutoUpdate`。修改父节点后在本步移动时同步。传送会刷新接触和 `state`。普通刚体的 `object` 绑定仍要求父变换为单位矩阵。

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
- **角色是物理世界里的一个物体（Jolt 的 CharacterVirtual）**：它有胶囊，射线会打到它。射击、视线、音频遮挡的射线要用 `layerMask` 排除角色所在的图层（`addCharacter({ layer })`）。
- 限制在 `WorldDesc`：`maxBodies`（默认 65536）、`maxBodyPairs`、`maxContactConstraints`；临时内存按这些上限推出（约每个接触 0.5 KB），超过 4 GB 报 `NV-PHYSICS-0001`。

## 确定性

Jolt 以 `CROSS_PLATFORM_DETERMINISTIC` 编译（无 FMA，浮点按精确模式），固定步长，接触事件排序后交付；`physics.stateHash()` 是所有刚体位姿和速度的哈希。同一场景、同一输入与同一步长是比较哈希的前提。线程数与平台变化仍需针对当前版本实测。**不要在步进之间改变创建物体的顺序**：物体的内部顺序就是创建顺序。

## 成本与验证范围

物理成本依赖活动刚体数量、接触和约束数、形状复杂度以及连通岛拓扑。总刚体数不能代表同样的活动负载。使用项目自己的固定输入、步数、线程配置与 `stateHash()` 检查确定性，同时记录脚本和物理步进成本。性能结论应附当前版本与输入。

`bulkRead` 对发生位姿变化的刚体回调。同步到 `InstancedMesh` 时可通过 `addUpdateRange(i)` 标记变更范围，上传与回调成本需在实际项目测量。

## 调试可视化

`new DebugView(renderer)`：`physics(world, center, radius)` 画碰撞形状线框（来自 `physics.debugLines`），最后 `debug.render(camera, ui.texture)`。线框用 Jolt 的调试渲染器生成，所有配置都编进去。
