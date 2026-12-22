# 录像：PNG 序列、拼图、mp4 与确定性回放

## 目标

把游戏某一段确定地录成逐帧 PNG、一张带帧号的拼图（给 AI 一眼看完）和一个 H.264 `video.mp4`（给人看）；用输入回放让同样的操作每次得到同样的画面；在打包后的游戏里重放同一份回放。

## 先快速定位，再看连续帧

只想定位操作问题时，给 `record` 加 `probe=起始:结束:步长`，帧号从 1 开始，区间含两端，结束不超过 `frames`，保持默认 `fps=60`。例如在仓库根目录：

```
nova job examples/24-third-person jump-1 record frames=200 input=replays/walk-jump-attack.json audio-checks=tests/action-levels.json probe=70:190:10
nova job examples/24-third-person jump-1 wait 30
```

- **执行 200 步，只存 13 张图**。在任务目录 `record` 里看 `contact.png` 和原帧号 `frame-0070.png` 至 `frame-0190.png`；不编码 MP4，`video` 为空。`frames` 是模拟步数，`captured_frames` 是截图数，`probe.last` 是实际最后一张的帧号。项目画质、操作断言和可选的离线混音不抽样。示例的音量条件只针对这个回放，不是通用标准。
- 看 `report.json` 的 `replay`、`audio` 与失败时的 `first_failure`。例如第 80 帧应有跳跃声却为静音，若 `captured:false`，保留相同输入、帧数和音量条件，换新任务 ID，把选项替换成 `first_failure.retry`（这里为 `probe=77:83:1`）。这会另跑一轮，不会从旧录制中补出画面。要观察没有断言的反转、闪烁或滑动，主动选步长 1，或去掉 `probe` 录全段。
- 混音复核页可跳转到失败帧；没有截图时明确标注沿用哪张图，前后按钮只切实际截图。全段波形、音量检查和回放结果不能证明未截图时的视觉效果。

## 用短片检查动作与声音

从实际操作中选一小段能触发问题的回放。先保存需要保留的上次输出，`nova record` 会重建 `.nova/record/` 并清理 `.nova/shots/contact*.png`。回放中的断言和事件应与片段长度相符。用 `fps=60` 观察原速，逐帧看动作开始、接触、离开和恢复。若机位遮挡，保留玩家视角后再加诊断机位。只看状态值容易漏掉方向相反、挂点漂移和 UI 提示过期。

使用已有 `AudioSystem` 时，无须改游戏入口：

```
nova job D:/work/mygame clip-1 record frames=90 input=replays/probe.json audio=1
nova job D:/work/mygame clip-1 wait 30
```

打开 `.nova/jobs/job-clip-1/record/review.html`，使用同一轮的 `mix.wav` 与 PNG 逐帧查看或慢放。直接 `nova record` 则输出到 `.nova/record/`。`mix.json` 记录量化前逐帧线性 RMS 和绝对峰值，WAV 为 48 kHz 双声道 PCM16，每帧每声道 800 个样本。音频录制要求 60 Hz、默认速度、原项目入口、无设备且没有其他手动 `render()`。通过 `onFrameEnd` 在普通帧回调结束后读取一次混音；项目仍负责更新音频。录制入口在 `.nova` 内临时生成。

若要验证声音，用 `audio-checks=replays/levels.json` 代替 `audio=1`。如下仅是某项目的示例，各区间从 1 起、两端包含，逐帧检查，阈值由项目自定：

```json
[{"start":20,"end":20,"minRms":0.1}, {"start":35,"end":49,"maxPeak":0}, {"start":50,"end":50,"minRms":0.01}]
```

音量条件支持 `minRms`、`maxRms`、`maxPeak`。录制完成但操作断言失败、回放未播完或音量越界，退出 2；播放器可跳到失败的操作帧或每条音频检查的首次失败帧。先检查 `replay.complete`、`replay.results` 以及 `audio.failed`。编码失败退出 1，保留已经生成的 PNG 和混音。只录片段时应提供对应片段的回放。

MP4 由图像序列编码，不带音轨。使用 `AudioSystem` 的项目可在确定性、无输出设备的测试副本中，在每次 `audio.update()` 后读取一次混音。以 48 kHz、每秒 60 步为例，每步读取 800 个立体声采样帧。读取会推进混音，已有读取逻辑时复用同一缓冲。以下片段用于项目已有的 `audio` 实例，完整测试见 [音频示例](../../examples/23-audio/tests/audio.test.ts)。

```ts
const samples = audio.render(audio.sampleRate / 60);
let peak = 0, sum = 0;
for (const x of samples) {
    peak = Math.max(peak, Math.abs(x));
    sum += x * x;
}
console.log(JSON.stringify({ peak, rms: Math.sqrt(sum / samples.length) }));
```

将模拟帧号和触发事件一起记录，比较触发前后、静音稳定后和恢复后的线性峰值及均方根。存在背景声时可加一组不触发事件的同输入对照。单次总混音增大无法识别具体声源。设备延迟、听感和真实时间的音画同步要另测。

## 前置

- 引擎已构建，含 `build/dev/bin/nova_mp4.exe`（`nova build` 生成；源码 `tools/mp4`，用 Windows Media Foundation 编码，**不需要 ffmpeg**；PATH 上有 ffmpeg 时 `nova record` 改用它，`libx264 yuv420p`）。
- 项目能 `nova check` 通过。回放文件格式见 [ctl.md](../architecture/ctl.md)「输入与回放」。

## 步骤

最短配方：

```
nova record D:/work/mygame frames=120 fps=30
# → D:/work/mygame/.nova/record/{frame-0001.png … frame-0120.png, contact.png, video.mp4}
```

1. **录像**：`nova record <项目> frames=N [fps=60] [key=value ...]`。固定以 `headless=1 hot=0 ctl=0 seed=1 shots=1:N:1 frames=N` 运行（确定性、无窗口、固定 1/60 s 步长，所以同一构建同一机器上可重复），再把每帧复制成 `frame-NNNN.png`，拼图 `contact.png`，并编码 `video.mp4`。
   - `fps=` 只决定 mp4 的播放帧率，**不会传给引擎**（引擎的 `fps=` 是帧率上限）。N 帧、fps 30 → 视频时长 N/30 秒。
   - 其余 `key=value` 原样传给 `nova run`：`mode=pt`、`res=1280x720`、`view=autoplay`、`input=replays/x.json`。
   - 不能覆盖上面固定的那几项；想要真实时间步长的录像不是这个命令的用途。
2. **先看拼图再看视频**：`contact.png` 是 ⌈√N⌉ 列的网格，每格左上角标 `F<帧号>`（格宽限制在 96–480 px），打开它就能判断动作是否发生、何时发生。只想要拼图/部分帧时用 `nova run <项目> headless=1 seed=1 shots=起始:结束:间隔`（输出在 `.nova/shots/`）。
3. **单独编码或验证 mp4**：
   ```
   build/dev/bin/nova_mp4.exe <帧目录> <out.mp4> [--fps N] [--kbps N] [--prefix frame-]
   build/dev/bin/nova_mp4.exe --verify <video.mp4>      # 用 MF 解码器读回整个文件，打印帧数/尺寸/时长
   ```
   奇数尺寸会补 1 像素；默认码率约 0.12 bit/像素/帧，至少 4 Mbit/s。
4. **录下一段真实操作变成回放**：`nova run <项目> record-input=.nova/rec.json`（相对项目目录；退出时写文件）。录到的是脚本实际看到的事件，包含 `ctl input.send` 注入的键盘/鼠标/手柄事件；`checks` 是空的，需要自己加断言（`{"frame":60,"eval":"表达式","equals":值}`，表达式要返回 JSON 可比较的值，布尔最稳，坑 37）。
5. **用回放录像**：`nova record <项目> frames=120 input=replays/move-right.json`。`input=` 本身就会开启确定性模式；回放文件里的 `seed` 字段与命令行 `seed=` 谁优先未验证。回放事件帧号是模拟帧，从 1 开始。
6. **纯检查回放（不录像）**：`nova run <项目> headless=1 input=replays/x.json`。没给 `frames=` 时跑到最后一个事件/断言所在帧就退出；任一断言失败写 `NV-CTL-0002`，摘要 `"result":"replay-failed"`，退出码 2，`replay.results` 逐条列出 `actual`/`expected`。
7. **打包后的游戏重放**：发行文件夹里的 exe 把每个参数都当 `key=value` 选项，回放从 `data/game.pak` 里读（`replays/*.json` 打包时自动进档案）：
   ```
   <游戏>.exe input=replays/showcase.json seed=1 frames=600
   ```
   把回放放在 exe 旁的 `replays\` 也行（`demos/hero-combat/README.md` 记录了这样跑 1500 帧、断言全过）。本文未重新打包验证这一步（见 [package-and-release.md](package-and-release.md)）。

## 怎么确认成功

- 摘要 `{"nova":"record","result":"ok","frames":N,"dir":...,"contact":...,"video":".../video.mp4"}`，`video` 非空。
- `ls .nova/record` 有 N 张 `frame-*.png`、`contact.png`、`video.mp4`。
- `nova_mp4.exe --verify .nova/record/video.mp4` 返回 `"result":"ok"` 且 `frames` = N（实测：3d 模板 12 帧、`examples/04-ctl-closed-loop`（带回放，fps=30）120 帧，时长 3.967 s）。
- 确定性：同一命令跑两次，`nova run ... seed=1` 摘要里的 `state_hash` 相同（登记了 `registerState` 才有意义）。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| `nova record needs frames=N` | 没给 `frames=`，退出码 5 | 加 `frames=N` |
| `the mp4 was not written: nova_mp4.exe is missing` | 没构建工具 | `nova build`；PNG 序列和拼图不受影响 |
| `the engine run failed (exit N)` | 脚本异常或着色器错误 | 看摘要里的尾部 stderr 和 `.nova/logs/latest.jsonl`；先 `nova check` |
| 视频是黑的/只有天空 | 相机没动起来或物体在第 N 帧之后才出现 | 看 `contact.png`；加大 N；游戏逻辑用 `onFixedUpdate` 而不是墙钟 |
| 回放里动作没发生 | 键名不对（SDL 键名，大小写不敏感）或事件帧号错 | 对照 `record-input=` 录到的文件；帧号从 1 开始 |
| `replay-failed`，`actual` 与 `expected` 不同 | 游戏逻辑变了，或断言表达式不返回布尔/可比较值 | 用 `ctl eval` 手动查表达式；确认是有意改动后更新 `equals` |
| 同一回放两次结果不同 | 逻辑里用了 `Math.random`/`Date.now`/墙钟（确定性模式下前两者已被替换） | 用 `random`、固定步长；比较 `state_hash` 找第一个分叉帧（`state-log=<文件>` 每帧一行哈希） |
| `ctl` 注入的事件没进回放 | 没带 `record-input=` 启动 | 启动时加 `record-input=` |
| 打包 exe 报 `ctl`/`inspect` 不可用 | Shipping 不含这些选项 | 只用 `input=`、`seed=`、`frames=` 等 |
| 录出的画面与 `nova run` 窗口里看到的节奏不同 | `record` 固定 60 Hz 模拟，窗口运行用真实帧间隔 | 以录像为准；要对齐就两边都加 `seed=1` |

## 相关文档

- [docs/architecture/ctl.md](../architecture/ctl.md)（回放格式、`shots=`、`nova record`）、[input.md](../architecture/input.md)（事件、手柄进回放）、[package.md](../architecture/package.md)（打包版命令行与回放）
- [docs/decisions/0006-ctl-time-and-golden-design.md](../decisions/0006-ctl-time-and-golden-design.md)、[0019-post-1.0-fixes.md](../decisions/0019-post-1.0-fixes.md)（mp4 的来历）
- 示例：`examples/04-ctl-closed-loop/replays/move-right.json`、`tests/fixtures/templates/third-person/replays/walk-jump-attack.json`、`demos/hero-combat/replays/showcase.json`
- 同目录：[screenshots-goldens-and-flip.md](screenshots-goldens-and-flip.md)、[new-project-and-iterate.md](new-project-and-iterate.md)
- 第三方：[sdl3](../third-party/sdl3.md)、[small-libs](../third-party/small-libs.md)
