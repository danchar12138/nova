# engine/asset

- **职责**：导入、烘焙、缓存、.pak、DirectStorage、流送调度
- **层级**：8（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **对外头文件**：`include/nova/asset/`
- **状态**：已实现（glTF 烹制、图像、虚拟化几何的构建与编码、程序化几何）

详细设计在该模块首次交付时补充到 `docs/architecture/asset.md`。
