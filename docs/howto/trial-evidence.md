# 查询和迭代本地回放证据

先创建开放简报和项目自己的输入回放。回放至少包含一个输入事件以及其后的断言，格式见 [回放说明](record-video-mp4.md)。

```powershell
python tools/nova.py trial D:/work/mygame --replay input.json
python tools/nova.py trial D:/work/mygame --status
python tools/nova.py trial D:/work/mygame --status --replay input.json
python tools/nova.py trial D:/work/mygame --replay input.json --final
```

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
