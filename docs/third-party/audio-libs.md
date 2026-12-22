<!-- nova-third-party: row="miniaudio" version="0.11.26" -->
<!-- nova-third-party: row="stb" version="master" -->
# miniaudio 与 stb（音频解码/设备输出；PNG/图片读写、OGG 解码）

| 项 | 内容 |
|---|---|
| 版本 | miniaudio 0.11.26 (877ea4a7c2601c7b0f2a44e83dfac42e6470fea6)；stb master (6b5799bae8a1fe3792691ef4b72ae26434c3e799)，与 `third_party/VERSIONS.md` 一致。stb 是按头文件各自编号的：`stb_image.h` v2.34、`stb_image_write.h` v1.19、`stb_vorbis.c` v1.25（各文件首行注释） |
| 锁定位置 | git 子模块 `third_party/miniaudio`、`third_party/stb`；`third_party/VERSIONS.md` 的 "miniaudio"、"stb" 两行，以及该文件开头关于 `stb_vorbis.c` 的说明 |
| 本文依据 | `third_party/CMakeLists.txt`（miniaudio、stb 段）、`third_party/glue/miniaudio_impl.cpp`、`stb_impl.cpp`、`stb_vorbis_impl.cpp`、`third_party/miniaudio/miniaudio.h`（版本宏、`MA_NO_*` 说明）、`third_party/stb/stb_vorbis.c`（头部与 `stb_vorbis_decode_memory`）；`engine/audio/include/nova/audio/audio.h`、`engine/audio/src/audio.cpp`、`engine/audio/CMakeLists.txt`、`lib/nova/audio.ts`、`engine/asset/src/image.cpp`、`engine/core/src/image_io.cpp`、`engine/core/src/pak.cpp`、`engine/core/CMakeLists.txt`、`engine/asset/CMakeLists.txt` |
| 许可 | miniaudio：公有领域 / MIT-0（`miniaudio.h` 开头）；stb：MIT / 公有领域（`third_party/stb/LICENSE`） |
| 引擎里的位置 | `engine/audio`（链接 `nova_miniaudio`、`nova_stb`）；`engine/core`（`image_io.cpp`、`pak.cpp`，链接 `nova_stb`）；`engine/asset`（`image.cpp`，自己编一份全格式 stb_image） |

## 它在 nova 里做什么

- **miniaudio**：`ma_engine`（混音 + 设备输出）、`ma_decode_memory`（wav/mp3/flac 解码）、`ma_audio_buffer` + `ma_sound`（一个播放实例）。3D 空间化**不用** miniaudio 的空间化（`MA_SOUND_FLAG_NO_SPATIALIZATION`），nova 自己算方位/仰角/距离/遮挡，只把结果写成 `ma_sound_set_volume/pan/pitch`（ADR 0009 第 4 条，[audio.md](../architecture/audio.md)）。
- **stb_vorbis**（OGG Vorbis 解码，ADR 0019）：miniaudio 自带路径需要 libvorbis，所以 `loadSound` 检测 `OggS` 魔数后走 `stb_vorbis_decode_memory`。
- **stb_image / stb_image_write**：截图和黄金图的 PNG 写入/读取（`engine/core/src/image_io.cpp`）、`.pak` 的 zlib 解压（`stbi_zlib_decode_buffer`，`pak.cpp`）、资产图像解码（`engine/asset/src/image.cpp`，含 HDR）。

**没有集成**：miniaudio 的编码器与波形发生器（`MA_NO_ENCODING`、`MA_NO_GENERATION`）、资源管理器、节点图、3D 空间化/多普勒、麦克风采集；Steam Audio / HRTF；音频总线与混响区（ADR 0019 列为未做；声学用 `roomImpulse` 自己做，ADR 0016）；其他 stb 头（`stb_truetype`、`stb_rect_pack` 等，仓库有但没编译）；`stb_vorbis` 的流式/pushdata API（只用整段解码）。

## 引擎怎么接它

调用链：`new AudioSystem({physics})`（`lib/nova/audio.ts`）→ `native.audioInit / audioLoadSound / audioPlay / audioUpdate…`（`engine/script/api/audio_api.h`、`engine/script/src/api_audio.cpp`）→ `nova::audio::Audio`（`audio.h`）→ miniaudio。

| 层 | 真实名称 |
|---|---|
| TS | `AudioSystem`（`load/createTone/createSound/play/follow/update/render/logSources/hasDevice/volume`）、`Sound`、`AudioSource`、`stereoLevels` |
| 引擎 | `Audio::hasDevice/createSound/loadSound/destroySound/soundDuration/play/stop/setPosition/setOcclusion/setVolume/setPitch/info/setListener/setMasterVolume/update/activeSources/render` |
| miniaudio | `ma_engine_config_init/ma_engine_init/ma_engine_uninit/ma_engine_set_volume/ma_engine_read_pcm_frames`、`ma_decoder_config_init(ma_format_f32, 0, 0)/ma_decode_memory`、`ma_audio_buffer_config_init/ma_audio_buffer_init`、`ma_sound_init_from_data_source/ma_sound_start/ma_sound_at_end/ma_sound_set_volume/set_pan/set_pan_mode/set_pitch/set_looping/uninit` |
| stb_vorbis | `stb_vorbis_decode_memory(mem, len, &channels, &rate, &short*)`：返回每声道帧数，输出 `short`，调用方 `free`；`audio.cpp` 里按 `extern "C"` 声明 |

- **设备与静默模式**：`Audio::Audio` 设 `ma_engine_config` 为 2 声道、`sampleRate`（TS 固定 48000）、`noDevice = !desc.device`；设备初始化失败（`ma_engine_init` 非 `MA_SUCCESS`）时记 `NV-AUDIO-0001` 警告并以 `noDevice` 重试，进入静默模式（`hasDevice()` 为 false，混音仍进行）。TS 里 `device` 默认 `!isDeterministic`（确定性运行 `seed=`/`deterministic=1`/`input=` 默认不开设备）。无设备时 `render(frames)` → `ma_engine_read_pcm_frames` 取混音；有设备时调用 `render` 报错。
- **解码路径**：`loadSound(bytes, name)`：以 `OggS` 开头 → stb_vorbis（`short` → `float / 32768`）；否则 `ma_decode_memory`（f32，声道/采样率沿用文件）。解码后整段 PCM 保存在内存，`play` 时为每个播放实例建一个 `ma_audio_buffer` 引用这块 PCM（不复制）。
- **句柄**：声音是递增 id；播放实例句柄 = (代数 << 24) | 槽号 + 1，结束的实例在 `play/update` 里回收，过期句柄报 `NV-HANDLE-0001`。
- **stb 编译单元**（`third_party/CMakeLists.txt`，目标 `nova_stb`）：`stb_impl.cpp` 定义 `STB_IMAGE_WRITE_IMPLEMENTATION`+`STBIW_WINDOWS_UTF8` 和 `STB_IMAGE_IMPLEMENTATION`+`STBI_ONLY_PNG`+`STBI_WINDOWS_UTF8`（**core 里的 stb_image 只读 PNG**）；`stb_vorbis_impl.cpp` 定义 `STB_VORBIS_NO_STDIO` 后 `#include "../stb/stb_vorbis.c"`（当 C++ 编译）。`engine/asset/src/image.cpp` 另有一份 `STB_IMAGE_STATIC` + `STB_IMAGE_IMPLEMENTATION` 的全格式 stb_image（含 JPEG/HDR；`engine/asset/CMakeLists.txt` 注释："static so the two implementations do not clash"）。

## 开关与参数

| 位置 | 项 | 默认 | 效果 |
|---|---|---|---|
| TS `AudioOptions` | `device` | `!isDeterministic` | false 或无声卡 = 静默模式 |
| TS `AudioOptions` | `physics`、`occlusionMask` | 无 | 传物理世界才有遮挡；掩码避免被角色自己挡住 |
| `AudioDesc`（C++） | `device`、`sampleRate` | true、48000 | 同上；`sampleRate = 0` 取 48000 |
| `PlayDesc` | `volume` 1、`pitch` 1、`loop` false、`spatial` false、`minDistance` 1 m、`maxDistance` 50 m、`rolloff` 1 | — | `pitch` 钳制到 0.1–10；`volume` ≥ 0；有 `position` 才 `spatial` |
| `createSound` 限制 | 声道 1..8，采样率 8000..384000 Hz | — | 不符合返回 `NV-AUDIO-0001` |
| 代码常量 | `kOccludedGain = 0.15` | — | 遮挡系数为 1 时剩 15% 增益（墙是闷住，不是静音）；距离衰减在最后 20% 距离线性淡出到 0 |
| miniaudio 宏 | `MA_NO_ENCODING`、`MA_NO_GENERATION` | 都定义 | 不编编码器和波形发生器 |
| stb 宏 | `STBI_ONLY_PNG`（core）、`STB_IMAGE_STATIC`（asset）、`STB_VORBIS_NO_STDIO` | — | 见上 |

## 关键 API 速查

- `ma_engine_init(&cfg, &engine)`、`cfg.noDevice`：`audio.cpp` 构造函数。
- `ma_decode_memory(data, size, &decoderConfig, &frames, &pcm)`：`loadSound`，结果用 `ma_free(pcm, nullptr)` 释放。
- `ma_sound_init_from_data_source(&engine, &buffer, MA_SOUND_FLAG_NO_SPATIALIZATION, nullptr, &sound)`：`play`；`ma_sound_set_pan_mode(…, ma_pan_mode_pan)`。
- `ma_sound_at_end`：判断一次性声音是否结束（用于回收槽位和 `SourceInfo.playing`）。
- `stbi_write_png`、`stbi_load`、`stbi_failure_reason`：`engine/core/src/image_io.cpp`；`stbi_zlib_decode_buffer`：`pak.cpp`；`stbi_loadf_from_memory`、`stbi_load_from_memory`、`stbi_is_hdr_from_memory`、`stbi_image_free`：`engine/asset/src/image.cpp`。
- `Audio::info(source)` → `SourceInfo{bearing,elevation,distance,attenuation,occlusion,gain,pan}`：日志里的 P6-6 数值来源。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 没有声音但没有报错 | 没声卡，或确定性运行（`seed=`/`deterministic=1`/`input=`）默认 `device: false`，进入静默模式（ADR 0009） | `audio.hasDevice` 看是否有设备；要听声显式传 `device: true`；日志里的数值照常输出，`audio.render(frames)` 取混音（测试用） |
| `NV-AUDIO-0001` 警告 "no usable sound device" | 设备打不开（无声卡、独占占用、远程会话） | 引擎已退回静默模式继续运行；真实声卡上的听感**未验证**（ADR 0009 "后果与未验证"） |
| `cannot decode sound '...'` | 不是 wav/mp3/flac/ogg，或 OGG 损坏 | 检查文件；OGG 走 stb_vorbis，要求合法 Vorbis（OggS 容器里装 Opus/FLAC 等其他编码的行为：未验证） |
| 声音被墙挡住没变闷 | 没传 `physics`，或射线图层掩码把墙排除了 | `new AudioSystem({physics, occlusionMask})`；遮挡由 TS 沿声源→听者的线段数表面（最多 4 个，每个 60%），C++ 只接收 0..1 的值 |
| 链接时 stb_image 符号重复 | `nova_core` 与 `nova_asset` 各有一份 stb_image | asset 那份是 `STB_IMAGE_STATIC`，不要去掉；core 那份只读 PNG，别用它读 JPEG/HDR |
| 读 JPEG/HDR 失败 | 用了 core 的 `stbi_load`（`STBI_ONLY_PNG`） | 走 `asset::decodeImageMemory`（`engine/asset`） |
| `render()` 报错 | 有设备时不允许 `render` | 测试里用 `device: false` |
| 同一时刻很多一次性声音 | 槽位按需增长，结束的在下一次 `play`/`update` 回收 | 每帧调一次 `audio.update()`；上限 0xFFFFFE |

## 版本相关事实

- miniaudio 0.11.26：首行 "v0.11.26 - 2026-10-31"；`MA_VERSION_*` 宏为 0/11/26。nova 只用高层 `ma_engine`/`ma_sound`/`ma_decode_memory` API（miniaudio 0.11 系列内保持兼容）。
- miniaudio 的 OGG：不带 libvorbis 时自己不能解码 Vorbis，所以 nova 走 stb_vorbis（`audio.cpp` 注释）；MP3/FLAC/WAV 用 miniaudio 内置解码器。
- stb 是"master"，没有版本标签：锁定靠提交哈希。`stb_vorbis.c` 的 `stb_vorbis_decode_memory` 只在没有 `STB_VORBIS_NO_INTEGER_CONVERSION` 时存在，nova 没有定义该宏。
- 采样率：引擎固定 48000 Hz；`ma_decode_memory` 配置声道/采样率为 0（沿用文件），播放时是否由 miniaudio 重采样到引擎采样率：未验证（`ma_audio_buffer` 带文件自身的 `sampleRate`）。
- Windows 后端（WASAPI 等）由 miniaudio 在运行时选择，nova 没有配置 `MA_NO_*` 后端宏。

## 升级检查清单

1. miniaudio：读 `miniaudio.h` 开头版本说明和 `CHANGES.md`；确认 `ma_engine_config.noDevice`、`ma_sound_init_from_data_source`、`ma_audio_buffer_config_init`、`ma_pan_mode_pan` 仍存在。
2. stb：只升 `stb_vorbis.c`/`stb_image*.h` 时分别核对它们首行版本号；新版 `stb_image.h` 的 `STBI_ONLY_PNG`/`STB_IMAGE_STATIC` 语义不变。
3. 编译 `nova_miniaudio`、`nova_stb`（第三方 TU 不进 `/WX`）和 `engine/audio`（`/W4 /WX`）。
4. 回归：示例 23（音频日志数值）、示例 24、`tests/unit` 里 app/asset 相关测试；用一个 OGG、一个 WAV 各验证解码时长；截图 PNG 往返；`nova package <项目> --verify` 的 pak 解压。
5. 更新 `third_party/VERSIONS.md` 两行（版本 + 提交哈希）与开头的 `stb_vorbis` 说明，同步本文件版本、两个 marker 和 [audio.md](../architecture/audio.md)。
