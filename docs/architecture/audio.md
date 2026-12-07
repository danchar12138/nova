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

## 混音总线、混响、闪避（ADR 0019 的推迟项，post-1.0 做了）

```ts
audio.bus("music").volume = 0.5;                 // 内置总线：master、music、sfx（play 的默认）、voice；新名字 audio.bus("脚步", { parent: "sfx" }) 建子总线
audio.bus("music").muted = true;                 // 静音但保留音量；bus.fade(音量, 秒) 线性渐变；音量变化默认 20 ms 渐变，不爆音
audio.play(line, { bus: "voice" });
audio.duck({ bus: "music", when: "voice", gain: 0.3, attack: 0.05, release: 0.5 });   // voice 总线有声音时音乐降到 0.3
audio.bus("sfx").reverb = { wet: 0.25, room: 0.6, damping: 0.5 };                     // 固定混响
audio.reverbZone({ center: [0, 0, 0], radius: 8, wet: 0.35, room: 0.8, blend: 1, bus: "sfx" });   // 听者进入区域才有混响（球 radius 或盒 size），update() 里按听者位置求值
```

- **实现**（`engine/audio/src/audio.cpp`）：每条总线是一个 miniaudio `ma_sound_group`（`MA_SOUND_FLAG_NO_SPATIALIZATION`），声源挂在所属总线上，子总线挂在父总线上；增益是 `volume × 静音 × 闪避` 由脚本合成后经 `ma_sound_set_fade_in_pcm_frames` 线性渐变（逐采样，与块大小无关）。混响是自写的 Freeverb 节点（8 个阻尼反馈梳状滤波 + 4 个全通，每声道，立体声间隔 23 采样），在总线输出和父总线之间插入（第一次 `wet > 0` 时创建）；`wet` 逐采样渐变；没有随机数，状态只归混音线程，所以 `audio.render` 离线结果逐采样可复现（测试里两次渲染逐位相同）。`wet` 回到 0 后尾音被截断，空闲时直通不耗时。
- **闪避和混响区在 `audio.update()` 里求值**（需要每帧调用）；闪避在状态变化时发一次渐变，所以不依赖帧率。混响区是“听者在里面”模型，作用在整条总线上，不按声源位置区分。
- 测试：`tests/projects/lib-tests/tests/audio-bus.test.ts`（音量、静音、master、子总线、闪避、混响尾音、可复现、混响区进出）。
- `audio.volume` 仍是引擎主音量，与 `bus("master")` 相乘。
- 同时修了一个旧问题：声源直接引用声音的采样内存，`destroySound` 会让它悬空；现在两者共享所有权，`audioReplaceSound`（热重载）同样安全。
