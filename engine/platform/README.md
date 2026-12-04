# engine/platform

- **职责**：SDL3 窗口与输入设备、文件系统、文件监听（efsw）、时间、显卡适配器选择、全局禁止对话框
- **层级**：2（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core
- **首次交付阶段**：P1
- **对外头文件**：`include/nova/platform/`
- **状态**：占位

详细设计在该模块首次交付时补充到 `docs/architecture/platform.md`。
