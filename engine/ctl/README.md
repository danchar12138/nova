# engine/ctl

- **职责**：实时控制协议服务端（JSON-RPC over 命名管道）
- **层级**：11（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset, physics, nav, anim, audio, ui, input, script
- **首次交付阶段**：P3
- **对外头文件**：`include/nova/ctl/`
- **状态**：P3 已交付：实时控制协议服务端（JSON-RPC over 命名管道）。

详细设计：docs/architecture/ctl.md
