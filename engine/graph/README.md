# engine/graph

- **职责**：Render Graph 编译器与执行器：资源别名、屏障、异步计算调度、图缓存
- **层级**：5（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu
- **首次交付阶段**：P2（最小版）/ P4（完整版）
- **对外头文件**：`include/nova/graph/`
- **状态**：1.0 保留的接缝（没有 C++ 实现；实际功能的位置见架构文档）

见 [docs/architecture/graph.md](../../docs/architecture/graph.md)。
