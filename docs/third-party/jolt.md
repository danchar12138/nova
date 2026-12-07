<!-- nova-third-party: row="Jolt Physics" version="v5.7.0" -->
# Jolt Physics（刚体、角色控制器、射线查询，跨平台确定性）

| 项 | 内容 |
|---|---|
| 版本 | v5.7.0 (cf16769bb0ede9c45d57d06068ff0689e9702f5c)，与 `third_party/VERSIONS.md` 一致；`Jolt/Core/Core.h` 里 `JPH_VERSION_MAJOR/MINOR/PATCH` = 5/7/0 |
| 锁定位置 | git 子模块 `third_party/jolt`；`third_party/VERSIONS.md` 的 "Jolt Physics" 行（引入阶段 P6，ADR 0009） |
| 本文依据 | `third_party/CMakeLists.txt`（Jolt 段）、`third_party/jolt/Build/CMakeLists.txt`、`third_party/jolt/Jolt/Jolt.cmake`、`third_party/jolt/Jolt/Core/Core.h`、`third_party/jolt/Jolt/Physics/PhysicsSettings.h`、`third_party/jolt/Jolt/Physics/Character/CharacterVirtual.h`、`third_party/jolt/Docs/ReleaseNotes.md`（v5.7.0 一节）；`engine/physics/include/nova/physics/physics.h`、`engine/physics/src/physics.cpp`、`engine/script/api/physics_api.h`、`engine/script/src/api_physics.cpp`、`lib/nova/physics.ts` |
| 许可 | MIT（`third_party/jolt/LICENSE`） |
| 引擎里的位置 | `engine/physics`（`nova_physics` 静态库，链接 `Jolt`；层级 9）；脚本绑定 `engine/script/src/api_physics.cpp`；TS 封装 `lib/nova/physics.ts`；调试线框 `lib/nova/debugview.ts` |

## 它在 nova 里做什么

刚体模拟（box/sphere/capsule/cylinder/hull/静态 mesh）、约束（fixed/point/hinge/distance/slider）、`CharacterVirtual` 角色控制器、射线/球扫/球重叠查询、接触和传感器事件、状态哈希（确定性回放检查）、调试线框。音频的声学射线（`roomImpulse`，ADR 0016）和音频遮挡射线也用这个世界做几何。**没有集成**：布料、布娃娃、车辆、软体、`HeightFieldShape`、`SaveBinaryState`（ADR 0019 把"布料/布娃娃用 Jolt"列为未做）。2d 模板不用 Jolt（ADR 0009 第 7 条）。设计文档：[docs/architecture/physics.md](../architecture/physics.md)，[ADR 0009](../decisions/0009-p6-gameplay.md)。

## 引擎怎么接它

调用链：`new Physics({...})`（`lib/nova/physics.ts`）→ `native.physicsCreate/physicsStep/...`（`engine/script/api/physics_api.h` 声明，`engine/script/src/api_physics.cpp` 实现，绑定由 `tools/bindgen` 生成到 `engine/script/generated/bindings.cpp`）→ `nova::physics::World`（`physics.h`）→ `JPH::PhysicsSystem`。

| 层 | 真实名称 |
|---|---|
| TS | `Physics`（`addBody/addBodies/body/removeBody/addCharacter/addConstraint/setLayerCollision/step/onContact/bulkRead/sync/raycast/sweepSphere/overlapSphere/stateHash/debugLines`），`RigidBody`，`Character` |
| 引擎 | `World::create/createBody/createBodies/step/readActive/drainEvents/raycast/sweepSphere/overlapSphere/createConstraint/createCharacter/updateCharacter/teleportCharacter/debugLines/stateHash/stats` |
| Jolt | `PhysicsSystem::Init/Update`、`BodyInterface`（`GetBodyInterfaceNoLock`）、`JobSystemThreadPool`、`TempAllocatorImpl`、`CharacterVirtual`、`NarrowPhaseQuery::CastRay/CastShape/CollideShape`、`DebugRenderer` 子类（收集线段） |

- **句柄**：引擎自己的 32 位句柄（高 8 位代数，不为 0）。`handleOfBodyIndex` 把 `BodyID` 序号映射回句柄；过期句柄报 `NV-HANDLE-0001`。
- **图层**：用户层 0–15。Jolt 的 `ObjectLayer = 用户层 | 0x100(静态位)`。`BpLayers` 只有两个宽相层（static / moving）；`LayerPairs` 维护 16 个 `uint16` 掩码，静态对静态永不碰撞；`setLayerCollision` 改掩码，全局生效，默认全部碰撞。
- **查询过滤**：`MaskFilter(layerMask)`（bit n = 用户层 n，TS 默认 `0xffff`）加 `QueryBodyFilter`（跳过 `ignore` 物体，**跳过所有传感器**）。
- **角色**：`CharacterVirtual`（胶囊，原点在脚，`mUp=+Y`，`mSupportingVolume=Plane(Y,-radius)`），每次 `updateCharacter` 调 `ExtendedUpdate`（`mWalkStairsStepUp=(0,stepHeight,0)`）。`mInnerBodyShape/mInnerBodyLayer` 设置了，所以角色在世界里有一个内部刚体，**射线会打到它**。
- **睡眠**：`BodyDesc.allowSleeping`（默认 true）→ `mAllowSleeping`；静态物体和传感器以 `DontActivate` 加入。`bulkRead/readActive` 返回醒着的物体，加上上次读取之后刚睡着的（给最后一次位姿），按 `BodyID` 序号排序。
- **事件**：`OnContactAdded/OnContactRemoved` 在工作线程跑，加锁收集；`mergeStepEvents` 在步末按（种类、a、b、点）排序，所以与线程数无关。仅 `contactEvents: true` 或 `sensor: true` 的物体产生事件。
- **注册**：`ensureJoltRegistered()` 用 `std::call_once` 做 `RegisterDefaultAllocator`、`Trace`、`new Factory`、`RegisterTypes`；Jolt 的 trace 转成 `log::debug("physics", ...)`。

## 开关与参数

CMake（`third_party/CMakeLists.txt`，全部 `FORCE`；`Jolt/Build` 默认值见 `third_party/jolt/Build/CMakeLists.txt`）：

| 选项 | nova 取值 | 效果 |
|---|---|---|
| `CROSS_PLATFORM_DETERMINISTIC` | ON（库默认 OFF） | 定义 `JPH_CROSS_PLATFORM_DETERMINISTIC`，禁用 FMA，浮点按精确模式；这是确定性的根基，**不可关** |
| `INTERPROCEDURAL_OPTIMIZATION` | OFF | 关 LTO |
| `ENABLE_ALL_WARNINGS` | OFF | 第三方警告不进 `/WX` |
| `ENABLE_OBJECT_STREAM` | OFF | 不编 ObjectStream/RTTI 序列化 |
| `DEBUG_RENDERER_IN_DISTRIBUTION` | ON | 所有配置都带 `DebugRenderer`（线框可视化是 P6 交付物） |
| `PROFILER_IN_DEBUG_AND_RELEASE` | OFF | 不启用 Jolt 自带 profiler |
| `FLOATING_POINT_EXCEPTIONS_ENABLED` | OFF | 不开浮点异常 |
| `JPH_USE_DX12/VK/MTL/CPU_COMPUTE` | OFF | 不用 GPU/CPU 计算（头发等） |
| `USE_AVX2/AVX/SSE4_1/SSE4_2` | 库默认 ON，nova 未改 | 指令集随库默认；`USE_AVX512` 默认 OFF |

`WorldDesc`（TS `PhysicsOptions` 同名字段，`physics.h`）：

| 字段 | 默认 | 效果 |
|---|---|---|
| `gravity` | `[0,-9.81,0]` | m/s² |
| `maxBodies` | 65536 | 1..16777214，超过报 `NV-PHYSICS-0001`；满了 `createBody` 报错 "world is full" |
| `maxBodyPairs` / `maxContactConstraints` | 65536 / 65536 | 传给 `PhysicsSystem::Init`；临时内存按它们推算 |
| `threads` | 0 | 0 = 硬件线程数 − 2（线程数 ≤ 3 时用 1）；**结果不依赖线程数** |
| `tempMemoryMb` | 0 | 0 = 32 MB + 每个接触约束 512 B + 每个物体 256 B；超过 4 GB 报 `NV-PHYSICS-0001` |
| TS `autoStep` | true | true 时在 `onFixedUpdate` 里 `step()`，`onFrame` 里 `sync()` |
| TS `substeps` | 1 | `PhysicsSystem::Update` 的碰撞子步数（引擎取 `max(1, n)`） |

`BodyDesc` 默认：friction 0.5、restitution 0、density 1000 kg/m³、`mass` 0（0 = 由密度×体积算；非 0 且 dynamic 时用 `CalculateInertia` 覆盖质量）、linear/angularDamping 0.05、`continuous` false（true → `EMotionQuality::LinearCast`）。`CharacterDesc` 默认：radius 0.35、height 1.8（必须 > 2×radius）、maxSlopeDegrees 50、stepHeight 0.35、mass 80、pushStrength 100。`CharacterInput.airControl` 默认 0.25。其余 Jolt `PhysicsSettings`（`mTimeBeforeSleep` 0.5 s、`mPointVelocitySleepThreshold` 0.03、`mNumVelocitySteps` 10、`mNumPositionSteps` 2）nova 未改，用库默认。

## 关键 API 速查

- `PhysicsSystem::Init(maxBodies, 0, maxBodyPairs, maxContactConstraints, bpLayers, objVsBp, pairs)`、`Update(dt, collisionSteps, temp, jobs)`：`physics.cpp`。
- `BodyCreationSettings`（`mFriction/mRestitution/mAllowSleeping/mIsSensor/mMotionQuality/mOverrideMassProperties`）：`Impl::makeSettings`。
- 形状：`BoxShape/SphereShape/CapsuleShape/CylinderShape/ConvexHullShapeSettings/MeshShapeSettings`，偏移用 `RotatedTranslatedShapeSettings`：`Impl::makeShape`。mesh 只能是 static，hull 至少 4 点（12 个 float）。
- `NarrowPhaseQuery::CastRay / CastShape（球扫）/ CollideShape（球重叠）`：`World::raycast/sweepSphere/overlapSphere`。射线法线翻转为朝向起点；方向不必归一化。
- `CharacterVirtual::ExtendedUpdate`：`World::updateCharacter`；`CharacterVirtualSettings.mMaxSlopeAngle/mMass/mMaxStrength`：`createCharacter`。
- `BodyInterface::GetPositionAndRotation/GetLinearVelocity`：`readActive`、`stateHash`。
- `PhysicsSystem::GetNumActiveBodies(EBodyType::RigidBody)`：`World::stats().activeBodies`（性能判断先看它）。
- `DebugRenderer`（`DrawLine/DrawTriangle/CreateTriangleBatch/DrawGeometry`）、`PhysicsSystem::DrawBodies/DrawConstraints`：`World::debugLines`，按 `NearFilter(center,radius)` 过滤。
- 状态哈希：`World::stateHash()` = FNV-1a 64 位，按句柄顺序混入所有**非静态**刚体（位置、四元数、线/角速度）和所有角色（位置、速度），输出 16 位十六进制。TS：`physics.stateHash()`；`registerState` 登记后进入 `state.hash`（见 [ctl.md](../architecture/ctl.md)）。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 物理每步突然很慢（几十到几百 ms） | 费用随**醒着的刚体数**增长，不随总数（ADR 0009 第 6 条）：1.5k 约 1 ms，5k 约 1.2–1.6 ms，12.5k 约 10 ms，25k 30–60 ms，5 万全醒 250 ms 以上；堆叠连成一个岛，一碰全醒；线程 4→28 只快约 1/3 | 看 `physics.stats().activeBodies`；让物体睡着（`allowSleeping` 保持 true）；把盒子摆成互不接触的列（B5 做法）；换更简单的形状或拆世界 |
| 射击/视线/遮挡射线总是打到玩家自己 | `CharacterVirtual` 有内部刚体，射线会命中 | `addCharacter({layer})` 放专用层，射线传 `layerMask` 排除；或传 `ignore` |
| 射线穿过触发区 | `QueryBodyFilter` 故意跳过传感器 | 要检测触发区用 `sensor: true` 的 `onContact` 或 `overlapSphere` |
| 同一输入两次运行状态哈希不同 | 改变了物体创建顺序（内部顺序即创建顺序）；或步长不固定；或在步进之间改了不该改的状态 | 保持创建顺序；用固定 `time.fixedDelta`（`step` 的 dt 建议 ≤ 1/30 s，API 上限 0.1 s）；用 `state-log=<文件>` 逐帧比哈希 |
| `NV-PHYSICS-0001` "needs more than 4 GB of scratch memory" / "world is full" | `maxContactConstraints`、`maxBodies` 太大，或物体数超过上限 | 降 `maxContactConstraints`（约每个接触 0.5 KB）或升 `maxBodies`；传明确的 `tempMemoryMb` |
| `NV-PHYSICS-0002` 世界不可用 | 热重载会销毁世界，脚本必须重建 | 在脚本入口重新 `new Physics()`；见 [errors.md](../errors.md) |
| 创建 mesh 动态刚体失败 | Jolt 的 `MeshShape` 只适合静态 | 动态物体用 `hull`（凸包） |
| 快速小物体穿墙 | 默认离散碰撞 | `continuous: true`（`LinearCast`）；子弹类用 `sweepSphere` 做命中检测 |

## 版本相关事实

- v5.7.0 的发布说明（`Docs/ReleaseNotes.md`）：MSVC Build Tools 14.52 配合 `/fp:fast` 会破坏 `Quat` 乘法和 `FlipSign`，整体模拟出错。nova 开启了 `CROSS_PLATFORM_DETERMINISTIC`（精确浮点），升级编译器时要重跑 P6-2 的确定性回放。
- v5.7.0 修复了"用差别很大的 dt 更新时热启动冲量比例爆炸"，但文档仍建议固定步长。
- v5.7.0 新增 64 位 `ObjectLayer` 选项（nova 没用，`ObjectLayer` 仍是默认 16 位，用户层 + 静态位 0x100 恰好放得下）。
- 确定性的保证范围：同一构建、同一输入；`CROSS_PLATFORM_DETERMINISTIC` 让不同平台理论上一致，但 nova 只在 Windows x64 验证（跨平台未验证）。
- 不同 Jolt 版本的状态哈希**不保证**相同：升级后黄金回放要重录。

## 升级检查清单

1. 读 `Docs/ReleaseNotes.md` 和 `Docs/APIChanges.md` 中新旧版本之间的条目；重点看 `CharacterVirtual`、`PhysicsSettings`、`BodyCreationSettings` 字段名变化。
2. 更新子模块和 `third_party/VERSIONS.md` 的版本与提交哈希，写 ADR。
3. 检查 `third_party/CMakeLists.txt` 里每个选项在新版 `Build/CMakeLists.txt` 里仍存在、含义不变；`CROSS_PLATFORM_DETERMINISTIC` 必须仍为 ON。
4. 编译 `engine/physics`（`/W4 /WX`，`Jolt` 目标为 SYSTEM）；确认 `physics.cpp` 的 include 路径和类名未变。
5. 跑示例 19 的单线程/多线程哈希一致测试、示例 24 的 1 万帧回放 3 次逐帧哈希、`bench/scenes/b5-object-stress`（游戏线程中位数 ≤ 8 ms）。
6. 更新本文件的版本号、`marker` 和"本文依据"，并同步 [physics.md](../architecture/physics.md)。
