# engine/render

- **职责**：只能用原生代码实现的渲染节点：Streamline（DLSS、帧生成、Reflex）、FidelityFX（FSR 3.1）、将来的 NRD、RTXDI、SHaRC/NRC、Mega Geometry、加速结构管理
- **层级**：6（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph
- **首次交付阶段**：P5
- **对外头文件**：`include/nova/render/`（`streamline.h`、`fsr.h`）
- **状态**：Streamline 与 FSR 已实现；其余节点在后续阶段加入

两个封装都是运行时加载 DLL（不在时 `create` 返回原因，引擎退回自研 TAA）。调用顺序见 `streamline.h` 的头注释；由 `engine/app/src/upscaling.cpp` 把它们接到 GPU 层的原生命令（`streamline.frame`、`fsr.frame`）和服务（`upscaler`）。设计见 [docs/decisions/0008-p5-upscaling.md](../../docs/decisions/0008-p5-upscaling.md) 和 [docs/architecture/render.md](../../docs/architecture/render.md)。
