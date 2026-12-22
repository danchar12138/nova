# engine/script

- **职责**：V8 宿主、ES 模块加载、source map、绑定运行时、热重载、Inspector
- **层级**：10（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **对外头文件**：`include/nova/script/`
- **状态**：P2 已交付：V8 宿主、ES 模块加载（esbuild 打包）、source map、绑定运行时、热重载、Inspector。

详细设计：docs/architecture/script.md
