# engine/asset

- **职责**：导入、烘焙、缓存、.pak、DirectStorage、流送调度
- **层级**：8（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene
- **首次交付阶段**：P4
- **对外头文件**：`include/nova/asset/`
- **状态**：占位

详细设计在该模块首次交付时补充到 `docs/architecture/asset.md`。
