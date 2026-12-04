# engine/render

- **职责**：只能用原生代码实现的渲染节点：Streamline、NRD、RTXDI、SHaRC/NRC、Mega Geometry、加速结构管理、GPU 场景数据
- **层级**：6（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph
- **首次交付阶段**：P4
- **对外头文件**：`include/nova/render/`
- **状态**：占位

详细设计在该模块首次交付时补充到 `docs/architecture/render.md`。
