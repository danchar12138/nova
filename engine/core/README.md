# engine/core

- **职责**：日志（JSONL）、Result、句柄、容器、数学、内存分配器、任务调度（enkiTS）、Tracy 打点、错误码表
- **层级**：1（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：无（仅第三方库）
- **首次交付阶段**：P1
- **对外头文件**：`include/nova/core/`
- **状态**：已实现（日志、任务系统、致命错误、图像读写、游戏归档 pak、版本信息）

详细设计见 [docs/architecture/core.md](../../docs/architecture/core.md)。
