# 查询和迭代本地回放证据

先创建开放简报和项目自己的输入回放。回放至少包含一个输入事件以及其后的断言，格式见 [回放说明](record-video-mp4.md)。

```powershell
python tools/nova.py trial D:/work/mygame --replay input.json
python tools/nova.py trial D:/work/mygame --status
python tools/nova.py trial D:/work/mygame --status --replay input.json
python tools/nova.py trial D:/work/mygame --replay input.json --final
```

发行前可用 [`nova package <项目> --verify-replay tests/input.json`](package-and-release.md) 在无编译器副本复查同一回放。按回放摘要比对，不将其写入或替代 `trial` 历史。

运行失败返回 2，运行通过返回 0。`--final` 必须在同一回放已有可运行候选后使用，失败尝试不会记为交付。首次可运行允许断言失败，与首次全部检查通过分开。

`--status` 不启动引擎，也不要求已构建，读取成功返回 0。其 `latest.passed` 和 `latest.delivery` 分别表示最近尝试的本地检查和交付状态。`observation_only` 始终为真，查询本身不能证明执行或质量通过。空历史返回 `empty`。最近失败的 `findings` 包含未通过断言的帧、表达式、预期和实际值，以及提前退出、缺图或输入变化等执行问题。

修改回放后可继续执行。历史顺序编号与整个需求的 `first_runnable` 保留，`replay_revision`、`plan_attempt` 和 `first_runnable_in_plan` 描述当前精确回放。`--status --replay` 按当前文件的原始字节摘要过滤，空白修改也会产生新修订。回放不同可能包含不同输入或断言，二进制不同也可能改变行为，比较时应读取 `replay_sha256` 和 `binary_sha256`。工具不把不同条件的结果合并为进步结论。

记录在项目的 `.nova/trials/<源码版本>/<需求摘要>/<顺序号>/`，包含执行记录、日志、引擎内部截图和范围内源码快照。查询只覆盖当前源码版本与原话对应的记录。旧记录没有诊断或二进制摘要时维持未知，新格式也核实失败尝试的快照。当前工作文件可以修改，保存的旧快照改变会拒绝读取。该检查没有签名或外部时间戳，不是防篡改审计。

从 v2.2.0 起快照覆盖项目自有普通文件，包括自定义目录内的几何、贴图、关卡和其他数据。根目录 `.git`、`.nova`、`node_modules`、`saves` 排除，链接输入会明确报错。安装包与其他外部依赖尚未完整封存，不能声明完整依赖闭包。本地回放通过仅证明本次执行的声明，不代表画面、物理模型或独立首轮评估通过。图片留在项目本地，不加入基础引擎。标准修订方法见 [ADR 0084](../decisions/0084-versioned-criteria-and-trial-feedback.md)。

开发者可运行 `python tools/verify_trial_workflow.py --output build/quality/<新目录>` 复验完整状态转换。工具只使用仓库外临时项目和本地引擎，截图及快照保留在指定输出目录，不代表独立模型评估。


## 运行时条件

从 v2.5.0 起，新尝试使用 schema 3，在本地 runtime/library 保存执行时的公共 TS/shader 库，并记录 exe、版本与库的运行时标识。stable_project_inputs 和 stable_runtime_inputs 分别记录执行前后是否一致，运行时变化会留下 runtime_inputs_changed，不能计为有效候选或交付。

nova trial --status 在每个回放修订内展示 runtime_revisions。旧记录缺失这些信息时 coverage_known 为 false，不推断与新运行时一致。查询只读，不需要当前已编译的引擎，也不会访问当前 lib。

两次执行间可以修改引擎，首次候选与原始失败继续保留。runtime_matches_first_in_plan 公布交付与首次候选是否使用相同的已记录运行时，条件未知时返回 null。它没有引入新的 --final 前置要求。安装包、任意外部文件、DLL、编译器和驱动仍未完整封存，没有签名或独立时间戳，不能把这些记录视为完整的可复现环境或独立验收。

## 比较首次候选与每次交付（v3.5 起）

```powershell
python tools/nova.py trial D:/work/mygame --audit
python tools/nova.py trial D:/evidence/copied-request --audit --archive
```

第一条读取当前版本、当前委托的完整本地历史。第二条接收复制出来的单个需求目录，目录应直接包含 `000001/report.json` 和后续尝试。无需原工程、当前版本相同或已构建引擎，不运行项目代码。保留的原始 `report.json` 内可能仍是旧路径，以 `attempts` 中相对新根目录定位的源码、截图、日志和报告为准。归档可能包括项目私有文本、资产和绝对路径，仅在允许的范围内传递。此命令不做匿名化。

- 先看 `first_runnable`、`first_passed`、`failed_attempts`、`deliveries` 和 `after_latest_delivery`。运行过不等于检查通过，检查通过也不等于主动交付。跨回放保留原始编号，审计不能用 `--replay` 隐去某次失败。
- `first_to_each_delivery` 对比首次可运行和每次交付的源文件、回放、输入事件、断言、运行时和截图摘要。`removed` / `added` 保留重复次数；只改期望值也会显示。`same_ordered_checks` 还检查顺序。`changed_outside_replay` 仅排除双方同一路径的回放，其他改动可能是简报、测试、资产或代码。画面摘要相同不能说明交互相同。没有对应交付时 `first_to_latest_delivery` 为 null。
- `recorded_trial_elapsed_s` 是已记录尝试的局部耗时合计，不是开发总工时。工具不知道未执行 trial 的修改、模型调用或人工干预，不据此认定一次生成或首轮完成度。

### 自选需求关联和用量记录

在回放的每条 `checks` 中可选填 `requirement_ids`，例如 `{"frame":8,"eval":"state.finished","equals":true,"requirement_ids":["user-request"]}`。ID 必须在同次保存的 `brief.json` 的 `requirements` 中，且每条断言内不重复。不要求绑定，绑定也不改变运行结果。`requirements` 按原始文本列出关联的零基断言编号和失败或未执行的编号；`unlinked_requirements`、`unmapped_checks` 分别列出无关联要求、无关联断言。作者声明的对应关系不能证明需求满足。schema 3 无关联记录，schema 1、2 的对比覆盖未知。

执行时可追加 `--usage D:/evidence/increment.json`，路径相对调用目录或为绝对路径。建议放在项目外，避免作为项目改动。文件示例仅说明格式，不是实际费用：

```json
{"id":"step-02","source":"adapter export","currency":"USD","amount_micros":12500,"input_tokens":2500,"output_tokens":800,"tool_calls":3}
```

`id`、`source`、三位大写 `currency`、非负整数 `amount_micros` 必填；金额为货币单位的百万分之一。其余三个非负整数可省略。每次提供未记过的增量，不传累计账单，不包含密钥。`id` 在同版本同委托内唯一，执行失败也保留增量。`usage.reported_micros_by_currency` 分币种列已报小计，`missing_attempts` 列缺报尝试；即使每次都有记录也不是已核实的实际账单。旧 `model_cost` 仍为未知。

新记录为 schema 4，增加交付请求、日志摘要和可选增量。读取 schema 3/4 时复核已有范围内的源码清单、运行时、截图、回放与执行结论，拒绝矛盾记录。报错应检查原始归档，不能通过改写旧结果修复。没有签名、可信时间戳或独立身份验证，不能排除整体替换、截断尾部或漏记尝试。`independent_evaluation` 始终为 false。

## 区分调试输出和断言值（v3.12.1）

`nova ctl eval` 可以为了看清复杂对象而显示简写；回放检查不再用这种显示结果作比较。断言表达式应返回 JSON 数据：有限数、字符串、布尔值、实际的 null、密集数组或普通对象。有限数值的类型数组可以直接比较为数组。嵌套容器上限 128 层。需要验证 Map、类实例、异步结果等对象时，项目自行选出要检查的数据，不能用调试摘要代替。

```json
{"version":1,"events":[{"frame":1,"type":"key","key":"w","down":true}],
 "checks":[{"frame":2,"eval":"globalThis.player?.target === null","equals":true}]}
```

这里项目自己暴露 player。若 player 不存在，该表达式为 false。若直接检查 `globalThis.player?.target` 与 null，缺字段得到 undefined，断言求值失败，而不是误认目标为空。看 `findings[].observed.evaluation_error` 和对象路径；此时 `actual: null` 是无结果标记，不是真实读取的 null。不要把 `NaN` 改写成字符串来压过失败；若要求有限值就明确检查 `Number.isFinite(...)`。

新记录为 schema 5。执行摘要、`--status` 的 latest 和 `--audit` 的每个 attempt 都有 `replay_receipt`，列出协议、计划事件数、进入帧输入队列的事件数、计划与执行的断言数、调度是否完整。`complete` 为真仍可能断言失败；队列计数不能证明游戏回应、交互正确或画面可信。调度缺报或计数不匹配时看 `replay_dispatch`，不能算通过或交付。主动用 `nova run ... frames=1` 做局部预览是允许的，它的退出码 0 不等同完整回放通过。旧归档按原记录读取，收据显示 null，不补发新证明。

## 交给他人看：首次候选与最近交付（v3.14.0）

```powershell
python tools/nova.py trial D:/work/mygame --audit --review-pair D:/handoff/run01
python tools/nova.py trial D:/archives/copied-request --archive --audit --review-pair D:/handoff/run02
```

交接是可选的，普通运行和查询不依赖图像解码。需与 `nova shots` 相同的 Pillow；目录必须是工程或所选归档以外的新目录。不会执行归档代码、改写原始尝试或自动上传。终端输出仍是**私有的完整审计**，可能含原话、断言、日志位置及绝对路径。

1. 保留本次完整 `--audit` 结果，先核对失败尝试、交付后记录、回放、运行时和测试变更。选择整个需求首次可运行候选（允许断言失败），以及之后最后一次成功 `--final`，不以最近一次失败、首次通过或某个新回放的首帧替换它们。两次均需 schema 3 以上的可核对输入。旧版没有新调度证据时仍为未知。
2. `private.json` 私存随机编号、A/B 对应关系、原截图和报告摘要、对比条件及包摘要。`same_pixels` 为真说明两张导出图相同，不能据此说有画质差异。尺寸不同会标明，既不缩放也不补边。即使条件相同，仍要人工检查是否同场景、同机位、同设置。
3. **检查实际画面**中的署名、时间、游戏内文字、敏感信息和资产授权。确认可分享后只发 `pair.zip`，不发外层目录。包内只有 `A.png`、`B.png` 和 `pair.json`，不含源码、答案、原名或原图文本元数据。8 位普通 RGB 或不透明 RGBA 的 RGB 通道原尺寸保留；拒绝有透明度、多帧、额外色彩配置或朝向覆盖等不适用输入。图中已有水印或构图暗示不会被自动遮挡。
4. 请独立评审者按实际委托事先约定的维度记录编号、判断、依据与不确定项，再由保管人核对摘要和对应关系。没有默认构图、品味、参考图、胜方或分数。包只提供两张静帧，不能测操作、运动、稳定性或证明独立性。`scores: null` 不是零分，`independent_evaluation: false` 不因导出而改变。

### 核对收回的静帧评分（v3.18.0）

在发包前由项目与评审方约定**一个**问题、整数尺度、数值方向、收集方式和参与者。每人只收到公开包和答题要求，独立记录回答。单独保存导出收据，尤其是 `private_sha256`，不要公开对应关系。每份回答是 UTF-8 JSON 对象，以下字段全部必填且不加其他字段：

| 字段 | 取值 |
|---|---|
| `schema` | 整数 1 |
| `packet`、`archive_sha256` | 包内 `pair.json` 的 packet；所收到的原始 `pair.zip` 文件的 SHA-256 小写十六进制串，不能用解压后的文件摘要 |
| `reviewer` | 不含个人信息的唯一代号，1–64 个 ASCII 字母、数字、下划线或短横线，不区分大小写 |
| `criterion`、`scale` | 事先约定的非空单行可打印题目（最多 500 字符）；`[下界, 上界]`，两个递增整数，均在 0–100 内 |
| `A`、`B` | 对照公开包文件名填写两个界内整数；不确定或缺失不填零代替，另记未回应原因 |

保管人把每份原始回答单独保存到交接目录的 `responses/`，只放 `.json` 文件。记录应邀、缺席、作废和异议，另存依据与评审条件，不要按分数筛选回答。用原工程同一版本或发包时的归档读取：

```powershell
python tools/nova.py trial D:/archives/copied-request --archive --audit --review-results D:/handoff/run02
```

`review_results` 包含答卷数、各文件摘要、原对照条件与 `scores`。和原导出收据核对两个摘要；没有回答时 `responses: 0, scores: null`。有回答时 `first_mean`、`delivery_mean` 是按私有映射还原的首次候选与最近交付均值，`paired_delta_mean` 是每人交付减首次的差再取平均，另列数字较高的一方和相等次数，不判胜负。题目或尺度混用、重复代号、错包、缺项、交接后有新交付时拒绝整批，不输出部分均值。若原导出后只是新增失败等非交付尝试，保留全历史并允许核验。回收需能复现相同的 PNG 与 ZIP 字节，编码环境变化时用原环境和原文件核对，不能重发新包冒充原包。

审计结果仍为私有信息。工具不识别代号背后的人，不证明独立性、盲法、回答完整性或真实情境；图像相同或条件不同时尤其不能把数值解释为画质进步。见 [ADR 0131](../decisions/0131-trial-review-results.md)。

## 图形命令是否真的执行（v3.14.2）

`nova run` 正常收尾的摘要含 `gpu_command_errors`。例如 `nativePass` 提交了未注册的处理器，即使 JS 断言全过、图形调试层报告 0，运行仍会报告 `render-error`、`NV-GPU-0007` 和退出码 1。若同时有已报告的图形后端或脚本启动故障，优先保留原错误。先在引擎日志按帧查明缺少的资源或处理器，修复项目或扩展，不要以降低画质替代。

`nova trial` 的本次结果、`--status` 的 latest 和 `--audit` 的各次尝试都列出计数。执行错误不能计作有效候选或 `--final` 交付；失败记录保留在 `findings`，命令退出码为 2。没有计数字段的旧尝试显示 null，不按新条件追认或撤销历史结论。计数为 0 只表示没有检测到这些执行错误，不能单独证明每个像素正确、画面完整或满足委托。

## 可玩交付的分项反馈

静帧 A/B 无法检验游戏是否好操作。需要试玩时，在同一源码版本下使用已通过的 `trial --final`，保留原工程和回放。示例中项目 `nova.json` 的 `name` 为 `Demo`：

```powershell
nova package D:/work/mygame --trial-delivery
nova trial D:/work/mygame --audit --playtest D:/work/mygame/.nova/package/Demo
nova trial D:/work/mygame --audit --playtest D:/work/mygame/.nova/package/Demo --ratings D:/reviews/answers
```

- 第一步复查项目输入与开发运行时，核对 Shipping 版本，重新录制并复跑交付的交互。未指定 `--frames` 时录制长度至少覆盖末次断言，显式指定过短则不通过。`--verify-replay` 可额外指定其他任务。项目改动后需重新记录交付。该功能不要求项目使用任何指定画面或交互形式。
- 第二步只读，复核发行目录的相对文件名、字节数和 SHA-256 与交付记录，返回 `playtest.playtest_id`。可连同同级 `Demo.package.json` 私下归档，在 `trial <归档> --archive --audit` 下复核。保留原始发行目录不动，在副本上试玩。只发审核过的游戏副本、编号和约定要求，不发送私有报告、试运行历史或简报。分发前检查项目自选数据和授权。
- 第三步读取独立目录中每位评审的一份 UTF-8 JSON。字段恰为：`schema` 整数 1、`playtest_id`、`reviewer`（同静帧匿名代号）、`rubric`（事先约定的评分说明或版本号，单行 1–500 字符）、`scale`（0–100 内两个递增整数）、`scores`（只含 `gameplay` 玩法、`controls` 操控、`visuals` 画面、`stability` 稳定性、`requirements` 需求符合度五个界内整数）。操作环境、参与方式、时长、缺席及异议另记。错包、混量表、重复代号、缺维度均不输出部分均分。
- 没有答卷时 `responses=0, scores=null`。有答卷时按维度分别给算术均值，不给总分、胜负、AAA 或照片级判断。答卷不证明评审身份、实际游玩、独立性或盲法。费用沿用 `audit.usage` 的自报范围；缺报不是免费。详见 [ADR 0151](../decisions/0151-playable-delivery.md)。
