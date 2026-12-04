# engine/gpu

- **职责**：L1 GPU 对象实现：资源、管线、bindless 堆、Slang 编译服务、PSO 缓存、上传与回读
- **层级**：4（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi
- **首次交付阶段**：P2
- **对外头文件**：`include/nova/gpu/`
- **状态**：P2 已交付：L1 GPU 层：资源、bindless 描述符表、管线、Slang 编译与热重载、命令流、回读。

详细设计：docs/architecture/gpu.md
