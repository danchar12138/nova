# {{name}} · Nova

引擎源码：`{{engine}}`。下文 `nova` 指 `{{engine}}/nova.cmd`。入口由 `nova.json` 指定，项目用 TypeScript，着色器可用 Slang。`.nova/` 是本机运行数据。

## 开放创作

从用户原话和实际体验决定设计。默认参数只说明省略配置时的行为。示例、测试和性能基准只验证接口或测量条件，不代表最佳实现、品质上限或可直接交付的内容。可替换默认实现，组合公共接口，编写项目自己的几何、材质、着色器、交互或工具。内容由项目创作或按授权引入。

尽早操作实际版本，查看引擎截图与运行数据。按需求判断哪些临时内容影响体验，逐项替换或明确披露。区分刻意的风格选择和未完成的占位。保留首次可运行候选和最终交付证据。没有固定题材、镜头、配色、构建顺序或 FPS 目标。画质档固定，设备不支持时明确报告。

## 首次可玩时

- 从用户要求中选最容易失败的一段实际体验。先看玩家画面，按需比对提示与输入、显示与保存设置、近景文字方向、动作接触和声音。确认主要占位能否达到要求，再扩大内容。使用 `nova trial` 归档时，先创建 `brief.json`，保留首次候选。
- 场景图文用 `PlaneGeometry.image` 让顶行对齐，正面朝观察者。`nova inspect scene` 的 `imageAxes` 查 U/V 方向，仍需从实际机位核对遮挡与可读性。提示从 `input.actions.sources` 读取当前绑定，改键后重读并试按。见[方向与输入]({{engine}}/docs/howto/new-project-and-iterate.md)。
- 有窗口交付先确认用户期望的启动模式。桌面全屏用 `window.mode: "fullscreen"`；实时读 `windowState()`，核对 `requestFullscreen` 结果、相机、`renderer.resize`、`ui.resize` 与保存恢复。按需组合 `applyQuality`，在发行副本实测。见[显示与设置]({{engine}}/docs/howto/package-and-release.md)。
- 写自定义实现前先查公共能力，记录适用性和缺口。运动问题可用 `nova record <项目> frames=90 fps=60 input=<短回放>` 查看连续帧。快速定位加 `probe=10:90:5`，只抓选中帧、不编码；仍执行全程，失败按 `first_failure.retry` 用新 ID 补录。使用 AudioSystem 的项目加 `audio=1`，打开 `review.html` 逐帧复核；用 `audio-checks=文件` 验证事件和静音，MP4 本身无声。见 [录制与混音检查]({{engine}}/docs/howto/record-video-mp4.md)。
- 长任务用 `nova job <项目> <ID> package --verify` 等，原 ID 加 `wait 30` 或 `status` 查进度与结果。`running` 不等于通过，变更后用新 ID。等候时查现有报告，区分执行完成与取回结果的时间。旧发行副本和验收输出放在打包输入之外。交付时分开说明运行、体验与未测目标。
- 手脚跟随移动物体时共享场景挂点，不另算一套运动。Humanoid 用 `FullBodyIK.contact`，导入角色先查 `Animator.setIk` 与 `socketPosition`。验证方向、脱离和恢复，对照最终姿态与近景连续帧；小误差不代表动作自然。见 [动作与接触]({{engine}}/docs/howto/gameplay-recipes.md)。

## 按需查找

- `nova capabilities` 查部分公共入口和源码，不是能力上限。运行时用 `nova inspect graphics <项目>` 核对请求与实际路径，`nova inspect scene <项目>` 查对象、已展开属性和材质限制。近景漏面或明暗异常用 `nova inspect scene <项目> audit=true limit=10` 或 `auditGeometry` 查源网格绕序、退化、UV 和切线；绑定姿态不代表最终蒙皮。需要交付多模式时显式声明 `graphics.modes` 并核对包外结果，见 [发行与诊断]({{engine}}/docs/decisions/0153-observable-graphics-delivery.md)。
- 导出和单位见 [API]({{engine}}/docs/api/index.md) 与 `{{engine}}/lib/nova` 源码。模块说明见 `{{engine}}/docs/architecture`。可以直接阅读、修改和扩展实现。
- `nova brief <项目> "用户原话"` 可选，要求、假设与证据分开记录。`--check` 只检查结构。
- `nova check <项目>` 检查类型。`nova run <项目>` 运行。`nova run <项目> headless=1 frames=60 autoshot=30` 仅在已有画面输出时用于引擎截图。禁止截桌面。
- `nova ctl list` 查询运行中项目的控制能力。`nova test <项目>` 执行项目测试，核对执行数；无窗口 DLSS 启动失败时可显式用 `--test-upscaler taa` 检查逻辑，不算原画质通过。`nova trial <项目> --replay FILE [--final]` 保存候选和交付回放。
- `nova review <项目>` 提供诊断，结合项目意图核实适用性。`nova package <项目> --verify` 验证分发。命令末行 stdout 为 JSON，错误码见 [错误说明]({{engine}}/docs/errors.md)。
