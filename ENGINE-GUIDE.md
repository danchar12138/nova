# Nova 引擎指南

解压 Windows x64 SDK，运行 `nova.cmd new --workspace 游戏目录`。升级时追加 `--from-workspace 旧目录 --preview` 预检，去掉 `--preview` 创建新副本，旧目录可直接回用。

本指南只帮助你开始全新创作，不规定作品、风格、玩法或技术路线。需求和审美来自用户。其余帮助在代码、类型、命令、诊断与真实运行结果中按需出现。

在工作区根目录用 `.\nova.cmd`，下文简写为 `nova`。游戏位于 `project/`，引擎位于 `nova/`。工作区根目录的 `AGENTS.md` 提供创作和接手规则。

## 从空白项目开始

- 开发仓库用 `nova new --workspace 目录` 从干净提交或发行快照创建工作区，或用 `nova new 目录` 只建空项目。工作区的 `project/` 里也可调用 `..\nova.cmd`。单项目用对应引擎的启动器。工作区没有权限隔离。
- `workspace.json` 记录创建来源，`nova doctor --json` 核对当前程序。SDK 提供预编译程序。要改 C++，克隆对应提交的引擎仓库执行 `nova build`，或将其 `third_party/vendor/` 补入 `nova/third_party/vendor/` 后按 `rebuild_args` 重建。游戏 Git 跟踪项目、引擎源码与来源。`nova new --export 目标.zip` 导出整个离线工作区，单独克隆后从匹配 SDK 执行 `nova new --restore 工作区路径`。`engine/prelude.js`、TS 和 Slang 可直接编辑并重新运行。`run` 结果的 `script.loaded` 记录实际执行的启动脚本和应用脚本指纹。`NOVA_HINTS=off` 可静默任务提示，`nova api discover "需求原话"` 或 `--task 需求.md` 可补充本地候选。推测、未匹配片段与声明分开核对。
- 先核对用户原话、`nova.json`、`tsconfig.json` 和实际入口。当前目录有 `nova.json` 时，`check`、`run`、`record` 等可省略项目路径。先实现一个需求可见的结果，检查真实输出，再决定下一步。
- `nova --help --json` 列出当前环境可用工具。`nova 命令 -h` 查参数，加 `--json` 获取结构化帮助。可将 `help_args`、`next` 中的各项或 `lookup_args` 参数数组直接交给启动器。`nova run input -h` 给出回放结构与可运行输入。`run` 等命令可加 `--async` 在后台执行。`nova job list` 找回近期任务，复用 `status_args` 或 `wait_args` 取进度与结果。

## 就地发现和接管

- `nova api` 列出模块、工具和当前项目调用位置。`nova api AudioSystem Synth` 展开多个入口，`nova api input.wasPressed input.wasReleased` 对比操作。`nova api --all` 查完整名称。`nova api --project 目录` 恢复指定项目的使用现场。`nova api nova.json` 展开窗口和渲染配置。`nova search 纹理` 同查能力、源码、Shader、依赖和当前项目，`--source` 展开代码证据，`--live` 核对运行中的图形状态，`nova api --members Renderer` 展开成员，`nova api Renderer.render` 查签名与源码位置，`nova api batch Character.move CharacterInput` 一次查多个符号。`nova api NV-IO-0001` 查错误。`nova ctl` 可离线查看运行时控制方法。
- 从 `nova` 导入引擎能力。其他库由项目提供，不替换成引擎子集。可直接编写 Slang、GPU pass、材质和完整管线。检查其实际执行路径。项目对自动调度和资源层的显式接管优先。
- `script.entry` 是本次选择的入口，`entry_source` 区分默认、配置、覆盖或归档。覆盖时 `configured_entry` 保留原入口。录制沿用同一入口选择。结合 `loads` 与 `faulted` 判断加载与故障，不能仅凭路径断言运行成功。
- `display.requested` 对照 `display.window` 的实际客户区和 `display.output.last.target_px` 的帧尺寸。无窗口时没有 `window`。用 `onDisplayResize` 同步自绘目标与相机。
- `display.present` 看 SDR/HDR 实际来源、尺寸与缩放，`trace` 追查同帧写入和直接依赖；截断、未知或只提交命令都不是内容证明。`display.output` 查看首次提交 `first_blit`、原生处理器调用及抽样读回、实际采集帧。提交成功不等于屏幕显示，配置不等于重建生效。

## 观察与验收

- 用 `nova check` 检查项目。`nova run headless=1 res=1280x720 frames=60 autoshot=30` 在第 30 帧截图，运行到第 60 帧。省略 `frames` 时截完即止。单张图无法说明运动、操控或完整玩法。
- 用 `nova record frames=180` 录制。默认 `audio=auto`，有离线混音器就保留 WAV 并嵌入 AAC，没有则报告 `no-mixer`。必须有声轨用 `audio=1`，依次看 `mix_signal`、`audio.pcm_signal`、`media.decoded_signal` 判断浮点混音、WAV 和 MP4 是否静音。混音要求 60 Hz 和 `speed=1` 或 `speed=max`。静音视频用 `audio=0`。
- 复现交互时，运行用 `record-input=操作.json`，录制时加 `input=操作.json`。回放没跑完会返回 `replay-incomplete`。打开返回的 `manifest` 查看实际输入副本、启动种子、回放断言、最终状态哈希和媒体证据。`probe=1:180:15` 只抽帧，不覆盖完整录像。从 600 帧起，离线 SDR 连续录制可在同次录制中用硬链接共享完全相同的 PNG。修改单帧请替换文件，原地编辑需在录制时指定 `storage=separate`。编码失败按 `retry_args` 重试，不重跑模拟。
- 对照原始要求连续看画面、听声音、操作游戏。检查是否漏音、反向、遮挡或不同步。解码与信号检测可能遗漏背景声中的事件，不能替代听音。明确未观察和未覆盖项。
- 工程断言由项目按需求定义。通过只表示对应范围。不存在通用审美分数或玩法门槛。工作模型自审与独立外评分开，未知、失败、未观察不得写成通过。
