# 打包与发布

`nova package` 生成独立发行目录，并可在无开发工具的临时副本中验证启动与项目回放。`package.version` 是项目版本，独立于引擎版本。根目录 `brief.json` 默认不随游戏分发，运行确需该文件时由项目通过 `package.include` 指定。

## 生成发行包

先运行 `nova check <项目>`。缺少 Shipping 构建时，打包工具会自动构建。已有构建的版本或配置不匹配时需运行 `nova build --config shipping`。

```powershell
nova package D:/work/mygame --verify
```

默认输出到 `<项目>/.nova/package/<name>/`。项目可在 `nova.json` 的 `package` 对象中显式设置版本信息、`icon`、`frames`、`record`、`include` 与 `exclude`。未指定图标时不会生成引擎图标，也不注入引擎宣传文字。字段校验以 `tools/nova_tools/cmd_check.py` 与 `cmd_package.py` 为准。

- `frames` 指每次管线录制的帧数，默认 90。录制长度由项目所需路径决定。
- `record` 是启动参数数组的数组。除默认启动外，工具执行这些参数组、项目声明的画面模式及 golden 变体。只有实际执行过的管线进入包。遗漏路径会报 `is not in the packaged shader cache`。输入回放未执行完也会使录制失败。
- `include` 与 `exclude` 按项目相对路径执行 fnmatch。默认排除 `.ts`、`.slang`、`.md`、`tsconfig.json`、`golden/`、`tests/` 和 `.nova/`。检查显式 include 是否重新加入私有断言或文档。
- `--no-record` 复用上次着色器缓存。只有确认缓存覆盖当前源码与运行路径时才适用。

发行目录包含 exe、`data/game.pak`、运行库及 `licenses/THIRD_PARTY.txt`。源码、着色器编译器、验证层与 PDB 不进入发行目录。包外保留 `<name>.symbols/` 与 `<name>.package.json`。保留每次发行对应的符号文件，供崩溃还原使用。

## 验证范围

`--verify` 在 PATH 仅含系统目录的临时副本中启动发行程序。检查退出状态、截图、预热、运行时编译、编译器 DLL、脚本与 GPU 错误和回放调度。有项目 golden 时，图像差异也必须成功计算并满足项目限值。核对最后一行 JSON 的 `verify`，文件生成成功不能单独证明可交付性。

实际桌面模式应使用 `nova run <项目> window=fullscreen` 及项目支持的窗口参数运行，再用 `nova inspect graphics <项目>` 核对尺寸、模式和设备。项目定义切换操作、偏好及设置界面，并用 `package.record` 覆盖支持的组合。无头验证不覆盖桌面切换或硬件输入。

长时间运行可使用 `nova package <项目> --soak SECONDS [--also <另一个项目>] [--segment SECONDS]`。工具的内置判定和采样范围见 [打包架构](../architecture/package.md)。时长与报告必须随结论披露，短时运行不能证明长期稳定性。运行期间重新打包同一输出可能覆盖被测文件。

所有发行检查均为技术和工程诊断。结果中的 `assessment` 明确成品质量未经工具评定，`verify.verification_scope` 记录启动、项目回放数量、参考图及窗口与硬件音频的覆盖。`verify.coverage` 记录启动运行，逐条回放的帧数、输入投递、断言和音频调用见 `verify.replays[].coverage`。`project_replays` 为请求数，`project_replays_with_receipt` 为取得完整执行回执的数量。零回放仍可用于启动验证，不能推断玩家能正常操作。成品质量由工作模型结合需求与实际音画、交互自主审查。

## 崩溃、审计与许可

发行程序将日志与崩溃文件写入 `%LOCALAPPDATA%/<name>/`。崩溃文本中的模块偏移可以用对应 PDB 还原，工具核对 PDB GUID 与 age。

```powershell
nova crash symbolize <crash.txt> --pdb <name>.symbols
nova audit --package <包目录> --out D:/work/audit.md
```

审计检查文件归类、缺失子模块及开发专用文件。它不授予再分发权。核对 `third_party/VERSIONS.md`、随包许可及适用的第三方再分发条款，保留 `licenses/THIRD_PARTY.txt`。相关依赖说明见 [第三方索引](../third-party/README.md)。

## 复查实际发行版操作

```powershell
nova package D:/work/mygame --verify-replay tests/press.json --verify-replay tests/release.json
```

- 文件名由项目选择。用项目内、`.nova` 外的相对路径，格式与 [trial](trial-evidence.md) 的 v1 回放相同。每个文件至少一个事件和一个断言，最后一次检查不早于最后一次操作。不要只测“程序没退出”，应检查用户能观察到的实际状态。可使用项目自己的 `seed`。不需要 `brief.json` 或参考图。
- 参数可重复，隐含 `--verify`，不与 `--soak` 合用。先做普通启动检查，再逐个从全新临时副本、独立用户目录启动，按回放末帧截取引擎内部图像。使用无窗口路径，不能视作窗口、手柄硬件或其他设备实测。不会向项目补写 `trial` 尝试，不能把发行复验当成首次候选。
- 回放验证不代替着色器录制。若操作触发了额外变体，项目可在 `package.record` 添加 `["input=tests/press.json"]` 并给足 `--frames`。录制时未执行完输入或检查，即使预览进程退出 0 也会停止打包。验证用的临时输入不注入 `game.pak`；原有文件仍按常规打包规则处理，私有断言建议放在默认排除的 `tests/` 下，检查 `include` 没把它们重新加入。
- 读取命令最后一行 JSON 的 `verify.smoke_ok` 和按命令顺序的 `verify.replays[]`。逐条核对 `replay_sha256`、`replay_receipt`、`findings`、`screenshot` 与 `capture_sha256`。`shot` 是引擎临时路径。按 `verify.evidence_dir` 查包外独立运行目录，其中 `screenshot` 指向保留的截图，重复执行保留旧证据。断言或程序检查失败返回 2，其他回放仍会执行。诊断中可能含项目内部信息，不要把报告当成公开盲评包。

## 重复生成与可追溯验证

`--out` 可以选择项目内或项目外的新目录。已有空目录和含同名可执行文件、NPK1 档案的发行目录允许重新生成。普通非空目录会被拒绝，错误发生在构建与录制之前。输出不能覆盖项目根、入口源文件、仓库、Shipping 运行库或临时录制目录，名字需为合法 Windows 文件名。符号链接和重解析输出明确报错。旧发行目录内额外放入的文件仍会随重打包删除，资料应放在输出目录之外。

- 验证结果同时写入最新 `<name>.package.json`，`verification_status` 区分 `not_run`、`passed`、`failed`。未执行验证的打包成功不等于发行验证通过。
- 每次验证在包外 `<name>.verify/run-*/` 创建新目录。顶层 `report.json` 是本次验证结论，`package-files.json` 记录本次包内全部文件的字节数与 SHA-256。每个临时运行副本在启动前与清单比对，最后检查原包是否改变。清单不能证明作者身份、驱动或机器环境可信，也不记录期间改变后又恢复的文件。
- `smoke/` 与每个 `replay-N/` 留下完整 `engine.json`、`arguments.json`、`stdout.txt`、`stderr.txt`、引擎 `logs/`、截图与该次报告，回放另保留执行的 `input.json`。失败也留下记录。进程未启动或证据 I/O 出错时可能只有异常报告，不能描述为完整运行证据。
- 输出包、符号、验证目录和最新报告不会被下一次打包重新收进档案，即使 `include` 范围命中这些路径。反复验证会增加开发机证据占用，用户可按项目需求归档或删除。引擎不把这些图像与断言加入基础分发或新项目。
- 本地记录可含用户需求、路径、内部断言和源码信息，不能直接作为公开评审材料。它们不证明独立评审、首轮作品质量或照片级画质。复核首轮候选与交付继续使用 [trial](trial-evidence.md)。

## 打包已经记录的交付

`nova package <项目> --trial-delivery` 自动追加最新成功交付的回放，重新录制并在无编译器发行副本中复验。使用默认输出目录，不与 `--out`、`--no-record`、`--soak` 合用。普通打包无需试运行历史。如何核对可玩版本和独立收集评分见[回放证据](trial-evidence.md#可玩交付的分项反馈)。
