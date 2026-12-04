# engine/rhi

- **职责**：NVRHI 设备与交换链、Agility SDK、调试层与 GPU 验证、Aftermath、HDR 输出、显存预算查询
- **层级**：3（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform
- **首次交付阶段**：P1
- **对外头文件**：`include/nova/rhi/`
- **状态**：P1 已实现

详细设计见 [docs/architecture/rhi.md](../../docs/architecture/rhi.md)。
