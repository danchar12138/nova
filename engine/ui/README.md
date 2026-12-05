# engine/ui

- **职责**：用户界面：RmlUi（HTML/CSS 风格的 RML 文档）+ FreeType 字体；把每帧的绘制命令合并成一份顶点、索引和批次列表交给脚本层的绘制代码；输入转发、元素访问、事件队列
- **层级**：9（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset
- **首次交付阶段**：P6
- **对外头文件**：`include/nova/ui/ui.h`
- **状态**：已实现

没有 GPU 代码：C++ 只做版面、字体栅格化（按像素尺寸 × dp 比例重新栅格化，所以 4 倍缩放仍然清晰）和命令合并；`lib/nova/ui.ts` 把结果画进渲染器的界面层。一个进程一个界面上下文，只在游戏线程使用。设计和取舍见 [ADR 0009](../../docs/decisions/0009-p6-gameplay.md)。
