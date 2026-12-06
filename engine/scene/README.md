# engine/scene

- **职责**：原生场景存储（EnTT）、变换层级批量更新、渲染快照生成
- **层级**：7（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render
- **首次交付阶段**：P4
- **对外头文件**：`include/nova/scene/`
- **状态**：1.0 保留的接缝（没有 C++ 实现；实际功能的位置见架构文档）

见 [docs/architecture/scene.md](../../docs/architecture/scene.md)。
