# engine/anim

- **职责**：骨骼动画运行时：骨架、采样的动画片段、分层混合（加权混合、带关节遮罩的覆盖、叠加）、变形目标权重、两骨 IK、给 GPU 蒙皮用的蒙皮矩阵
- **层级**：9（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset
- **首次交付阶段**：P6
- **对外头文件**：`include/nova/anim/anim.h`
- **状态**：已实现

蒙皮本身（顶点变形）在 GPU 上由 `lib/shaders/nova/skin.slang` 完成，由 TS 的 `SkinnedMesh` 驱动。没有使用 ozz-animation：自研运行时覆盖同样的功能且不引入依赖，见 [ADR 0009](../../docs/decisions/0009-p6-gameplay.md)。
