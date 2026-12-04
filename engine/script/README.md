# engine/script

- **职责**：V8 宿主、ES 模块加载、source map、绑定运行时、热重载、Inspector
- **层级**：10（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset, physics, nav, anim, audio, ui, input
- **首次交付阶段**：P2
- **对外头文件**：`include/nova/script/`
- **状态**：占位

详细设计在该模块首次交付时补充到 `docs/architecture/script.md`。
