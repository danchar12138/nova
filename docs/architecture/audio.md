# 音频（engine/audio，lib/nova/audio.ts）

miniaudio 0.11.26（解码 wav / mp3 / flac，OGG Vorbis 用 stb_vorbis 解码，混音，设备输出）。3D 空间化自己计算，不用 Steam Audio（见 ADR 0009）。示例 `examples/23-audio`，演示 `examples/24-third-person`。

```ts
const audio = new AudioSystem({ physics });                   // 传入物理世界后，声音被墙挡住会衰减
audio.follow(camera);                                          // 监听者跟着相机
const step = audio.createTone(220, 0.1);                       // 或 audio.load("sfx/step.wav")
onFrame(() => { audio.play(step, { position: [x, y, z], volume: 0.5 }); audio.update(); });
```

- **空间化**：每个声源每帧计算相对监听者的方位角、仰角、距离、距离衰减（反比，参考距离和最大距离可设）和遮挡；声道增益来自方位角（等功率声像）。结果可以读出来（`source.info`）也可以写进日志（`audio.logSources()`，一行 JSON 一个声源：`source`、`bearing`、`elevation`、`distance`、`attenuation`、`occlusion`、`gain`、`pan`），P6-6 验收用这些数值和几何关系对照。
- **遮挡**：脚本层用物理射线计算：沿声源到监听者的线段连续发射射线，数出中间隔着几个表面（最多 4 个），每个表面挡掉 60%（遮挡系数 `min(1, 数量 × 0.6)`），再传给 C++。传了 `physics` 才有遮挡；射线的图层掩码可设，避免被角色自己挡住。
- **无声卡**：没有音频设备（CI、`nova sim`；确定性运行默认不开设备）时进入静默模式：混音照常进行但不输出；`audio.render(frames)` 直接取混音结果（测试用，`stereoLevels` 算左右声道电平）。`hasDevice` 告诉你当前是否有设备。
- 一个进程一个 `Audio`，只在游戏线程使用。
- **调试**：`DebugView.audio(system)` 画监听者、声源和连线，颜色随遮挡系数从绿（无遮挡）变红（完全遮挡）。
