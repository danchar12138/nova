# engine/graph

- **职责**：Render Graph 编译器与执行器：资源别名、屏障、异步计算调度、图缓存
- **层级**：5（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu
- **首次交付阶段**：P2（最小版）/ P4（完整版）
- **对外头文件**：`include/nova/graph/`
- **状态**：占位

详细设计在该模块首次交付时补充到 `docs/architecture/graph.md`。
