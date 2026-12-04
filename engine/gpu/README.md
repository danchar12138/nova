# engine/gpu

- **职责**：L1 GPU 对象实现：资源、管线、bindless 堆、Slang 编译服务、PSO 缓存、上传与回读
- **层级**：4（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi
- **首次交付阶段**：P2
- **对外头文件**：`include/nova/gpu/`
- **状态**：占位

详细设计在该模块首次交付时补充到 `docs/architecture/gpu.md`。
