# engine/app

- **职责**：主循环、命令行解析、项目配置加载、构建配置开关
- **层级**：12（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset, physics, nav, anim, audio, ui, input, script, ctl, test
- **首次交付阶段**：P1
- **对外头文件**：`include/nova/app/`
- **状态**：已实现（命令行与选项、主循环、无头模式、打包运行模式、统计日志）

详细设计见 [docs/architecture/app.md](../../docs/architecture/app.md)。
