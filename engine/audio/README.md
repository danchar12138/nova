# engine/audio

- **职责**：音频：miniaudio 播放（解码 wav/mp3/flac、混音、设备输出）；3D 空间化自己计算（方位角、仰角、距离衰减、遮挡），并可记录这些数值；无设备时静默渲染（测试和模拟用）
- **层级**：9（见 [modules.json](../modules.json)；只能依赖更低层级的模块）
- **允许依赖**：core, platform, rhi, gpu, graph, render, scene, asset
- **首次交付阶段**：P6
- **对外头文件**：`include/nova/audio/audio.h`
- **状态**：已实现（用自研空间化代替 Steam Audio，见 [ADR 0009](../../docs/decisions/0009-p6-gameplay.md)）

一个进程一个 `Audio`，只在游戏线程使用。遮挡由脚本层用物理射线计算后传入（`lib/nova/audio.ts`）。
