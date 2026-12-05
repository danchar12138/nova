# engine/nav

- **职责**：Recast / Detour 封装：从三角形烘焙分块导航网格、运行时重烘焙区域、路径与射线查询、随机点、离网连接、DetourCrowd 群体代理、调试线框
- **层级**：9（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset
- **首次交付阶段**：P6
- **对外头文件**：`include/nova/nav/nav.h`
- **状态**：已实现

导航网格分块存放（默认每块 64×64 体素），所有块在所有 CPU 核上并行烘焙，再按块序号串行加入（结果与线程数无关）。设计和取舍见 [ADR 0009](../../docs/decisions/0009-p6-gameplay.md)。
