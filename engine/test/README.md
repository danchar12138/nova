# engine/test

- **职责**：测试运行器、黄金图、FLIP、基准测试运行时
- **层级**：11（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset, physics, nav, anim, audio, ui, input, script
- **首次交付阶段**：P3
- **对外头文件**：`include/nova/test/`
- **状态**：占位

详细设计在该模块首次交付时补充到 `docs/architecture/test.md`。
