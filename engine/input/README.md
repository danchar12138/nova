# engine/input

- **职责**：输入映射、录制与回放
- **层级**：9（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset
- **首次交付阶段**：P3 / P6
- **对外头文件**：`include/nova/input/`
- **状态**：P3 已交付：输入事件 JSON、录制与回放。

详细设计：docs/architecture/ctl.md
