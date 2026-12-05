# engine/physics

- **职责**：Jolt 物理封装：刚体、形状、约束、角色控制器、射线与形状查询、触发器和碰撞事件、状态哈希（确定性检查）、调试线框
- **层级**：9（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset
- **首次交付阶段**：P6
- **对外头文件**：`include/nova/physics/physics.h`
- **状态**：已实现

一个进程一个 `World`，只在游戏线程使用；脚本通过 `engine/script/api/physics_api.h` 的绑定访问。物体用 32 位句柄（高 8 位是代数），过期句柄会报 `NV-HANDLE-0001`。设计和取舍见 [ADR 0009](../../docs/decisions/0009-p6-gameplay.md) 和 [docs/architecture/physics.md](../../docs/architecture/physics.md)。
