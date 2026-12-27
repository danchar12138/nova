# Nova 引擎指南

## 找到你的入口

在 Windows x64 上用 PowerShell。下文 `nova` 代表当前目录的 `.\nova.cmd`。

- **SDK**　在解压目录执行 `nova new --workspace ..\MyGame`，然后 `Set-Location ..\MyGame`。从源码仓库创建工作区要先 `nova build`，保持提交干净。目标目录为空或尚未创建。
- **工作区**　在根目录执行命令。游戏在 `project/`，可编辑引擎在 `nova/`。打开 `project/nova.json` 指定的入口，新建项目从 `project/src/main.ts` 的空帧回调开始。根目录 `AGENTS.md` 供 AI 接手。工作区不提供权限隔离。
- **独立项目**　从 `tsconfig.json` 的 `extends` 确认引擎路径，用该处的 `nova.cmd`。有 `nova.json` 的当前目录或配对工作区可省略项目路径。

## 按问题选择查询范围

| 什么时候 | 从哪里开始 |
| --- | --- |
| 第一次使用 | 裸跑 `nova` 列出当前环境所有命令。`nova 命令 -h` 看参数，追加 `--json` 可沿 `help_args` 逐层展开。`nova run input -h` 给出回放格式。 |
| 接手或忘记了上下文 | 重读需求、配置、当前改动。`nova api` 看模块、工具和静态使用位置，`nova api --project 目录` 指定项目。静态引用不保证实际执行。 |
| 复杂需求、跨模块或打算自己重写 | 先看 `nova api --all` 的完整名称地图。对照输入、状态变化、输出及验证方法，回查依赖和禁止条件。`shared_with` 指向共用声明。 |
| 只知道想达到的效果 | `nova api discover "需求原话"` 或 `nova api discover --task 需求.md` 补候选。`nova search 关键词` 跨层检索。语义相近可能方向相反，零命中也不能排除支持。 |
| 要选型或写调用 | `nova api Physics Camera` 对比入口，`nova api Physics.limitCamera` 或 `nova api batch 符号 ...` 核对签名、单位、前置条件和失败行为。配置查 `nova api nova.json`，错误查 `nova api NV-IO-0001`。 |
| 需要证据 | `nova search 名称 --source` 追到声明、实现、Shader、依赖和项目。`--live` 补充运行中的图形状态，`nova ctl` 离线查看控制方法。 |

**输出被截断时**，让 PowerShell 先保存完整对象，按需取字段。每次调用后工作区可能已变，改动后重新查询。

```powershell
$map = .\nova.cmd api --all | ConvertFrom-Json
$map.modules.PSObject.Properties.Name
$map.modules.physics
$map.members.Physics
```

`nova api --module physics` 和 `nova api --members Physics` 可按 `next.page` 翻页。看到 `partial`、`unresolved` 或 `truncated` 时核对缺项、换范围或读源码。即使返回 `ok`，仍需对照原始需求逐项找出可复现结果，特别是相反操作和不应触发的时机。`next`、`lookup_args` 和 `help_args` 内的参数数组可直接传给启动器。`NOVA_HINTS=off` 静默自动提示。

## 运行与接管

- `run` 等命令可加 `--async`。用 `nova job list` 找回任务，按 `status_args` 或 `wait_args` 查看结果。`nova doctor --json` 核对当前程序。
- 从 `nova` 导入引擎能力。其他库由项目提供，不替换成引擎子集。可直接编写 Slang、GPU pass、材质和完整管线。检查其实际执行路径。项目对自动调度和资源层的显式接管优先。
- `script.loaded` 记录启动和应用脚本指纹。`script.entry` 是本次选择的入口，`entry_source` 区分默认、配置、覆盖或归档。覆盖时 `configured_entry` 保留原入口。录制沿用同一入口选择。结合 `loads` 与 `faulted` 判断加载与故障，不能仅凭路径断言运行成功。
- `display.requested` 对照 `display.window` 的实际客户区和 `display.output.last.target_px` 的帧尺寸。无窗口时没有 `window`。自绘从 `RenderSurface` 按帧取目标，按实际宽高更新投影。可独立取用空间采样、时域重建和等比呈现。自管资源用 `onDisplayResize`。开发默认窗口，打包默认桌面全屏，可设 `window.mode`。窗口实测用 `nova ctl window.resize width=960 height=720`。
- `display.present` 看 SDR/HDR 实际来源、尺寸与缩放，`trace` 追查同帧写入和直接依赖；截断、未知或只提交命令都不是内容证明。`display.output` 查看首次提交 `first_blit`、原生处理器调用及抽样读回、实际采集帧。提交成功不等于屏幕显示，配置不等于重建生效。

## 观察与验收

- 用 `nova check` 检查项目。`nova run headless=1 res=1280x720 frames=60 autoshot=30` 在第 30 帧截图，运行到第 60 帧。省略 `frames` 时截完即止。单张图无法说明运动、操控或完整玩法。
- 用 `nova record frames=180` 录制。默认 `audio=auto`，有离线混音器就保留 WAV 并嵌入 AAC，没有则报告 `no-mixer`。必须有声轨用 `audio=1`，依次看 `mix_signal`、`audio.pcm_signal`、`media.decoded_signal` 判断浮点混音、WAV 和 MP4 是否静音。混音要求 60 Hz 和 `speed=1` 或 `speed=max`。静音视频用 `audio=0`。
- 复现交互时，运行用 `record-input=操作.json`，录制时加 `input=操作.json`。回放没跑完会返回 `replay-incomplete`。打开返回的 `manifest` 查看实际输入副本、启动种子、回放断言、最终状态哈希和媒体证据。`probe=1:180:15` 只抽帧，不覆盖完整录像。默认 SDR 直录，不留逐帧 PNG。偶数模拟帧可用 `fps=30` 保持时长。无损帧用 `storage=separate`。播放器不支持 AAC 时用 `review.html` 同步播放 WAV，或装有 FFmpeg 时加 `preview=mp3`。封装失败看 `retry_args`，采集中断看 `rerun_args`。
- 对照原始要求连续看画面、听声音、操作游戏。检查是否漏音、反向、遮挡或不同步。解码与信号检测可能遗漏背景声中的事件，不能替代听音。明确未观察和未覆盖项。
- 工程断言由项目按需求定义。通过只表示对应范围。不存在通用审美分数或玩法门槛。工作模型自审与独立外评分开，未知、失败、未观察不得写成通过。

## 转移与升级

- 从工作区执行 `nova new --export 目标.zip` 导出完整副本。只克隆游戏 Git 后，在匹配 SDK 下执行 `nova new --restore 工作区路径`。`workspace.json` 记录来源。
- 升级时在新的 SDK 下执行 `nova new --workspace 新目录 --from-workspace 旧目录 --preview` 预检。确认冲突后去掉 `--preview` 创建副本，旧目录保留。
- TS、`engine/prelude.js` 和 Slang 可改后重跑。重建 C++ 用对应提交的源码仓库，或将其 `third_party/vendor/` 补入工作区 `nova/third_party/vendor/` 后按 `rebuild_args` 重建。
