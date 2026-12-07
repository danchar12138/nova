# AGENTS.md：{{name}}（nova 游戏项目）

用 `nova` 引擎（模板 `{{template}}`）写的游戏，脚本是 TypeScript，着色器是 Slang。引擎仓库：`{{engine}}`；下面的 `nova` 是 `{{engine}}/nova.cmd`（等价于 `python {{engine}}/tools/nova.py`）。每个命令的最后一行 stdout 是 JSON 摘要，进度在 stderr；退出码 0 成功，1 运行错误，2 检查或测试失败，4 环境不满足，5 用法错误。

## 项目布局

- `nova.json`：`name`、`entry`（入口脚本）、`window`；可选 `golden`（黄金图）、`render`（渲染设置，如 `"mode": "pt"`）、`sim`、`package`。
- `src/main.ts`：入口。显示和输入放这里；**游戏规则放在不依赖渲染的文件里**（如 `src/game.ts`），这样测试、回放和 `nova sim` 能直接跑它。
- `tests/*.test.ts`：`nova test` 的测试（`import { describe, it, expect } from "nova/test"`）。`replays/*.json`：带断言的输入回放。`shaders/*.slang`：自己的着色器。`assets/`、`ui/`（`.rml`）：资源和界面。
- `tsconfig.json` 继承 `{{engine}}/lib/tsconfig.base.json`（`"nova"` 指向 `{{engine}}/lib/nova`）。`.nova/` 是缓存、日志、截图，不要提交。

## 命令

| 命令 | 作用 |
|---|---|
| `nova check <项目>` | 类型检查（有错误时退出码 1，给出 file:line）。改完代码先跑它 |
| `nova run <项目> [key=value...]` | 运行。无窗口截图：`headless=1 frames=60 autoshot=30`（截图在 `.nova/shots/`）；`seed=1` 确定性；`input=replays/x.json` 重放输入；`mode=hybrid\|pt\|reference` 渲染模式 |
| `nova test <项目> [--filter X] [--golden]` | 项目的测试；`--golden` 对比 `golden/default.png`（`--update-golden` 重新生成） |
| `nova ctl --project <项目> <方法> [key=value]` | 控制正在运行的游戏：`screenshot`、`eval code="..."`、`param.list`、`set 名=值`、`time.pause/step`、`perf.get`、`log.tail`、`state.hash`。`nova ctl list` 列出全部 |
| `nova record <项目> frames=N` | 确定性录像：PNG 序列、连续帧拼图 `contact.png`、`video.mp4` |
| `nova sim <项目> --runs=100` | 无画面批量模拟（游戏用 `sim.report({...})` 报告指标） |
| `nova package <项目> --verify` | 打包成可发行文件夹 |

**开发闭环**：`nova run <项目>`（后台）→ `nova ctl screenshot` 看画面（只用引擎截图，不截桌面）→ `nova ctl eval` / `set` 操作和调参 → `nova ctl log.tail`、`perf.get` 看数据。可复现的流程写成回放（`replays/*.json`，带 `checks` 断言）。

调试开关：`param("名字", 初值, { min, max })` 注册的值可以用 `nova ctl set 名字=值` 改；渲染器自动提供 `render.mode`、`render.debug`（`normal`、`albedo`、`depth`、`ao`、`gi`…，`off` 关闭）、`render.gi/ao/ssr/fog` 等，`nova ctl param.list` 看全部。把对象挂到 `globalThis` 才能被 `ctl eval` 访问；`registerState("名", () => 状态)` 纳入 `state.hash`（确定性检查）。

## 查 API

1. **类型和 JSDoc 就是文档**：`import { ... } from "nova"` 的全部导出在 `{{engine}}/lib/nova/`（每个模块一个文件，`index.ts` 汇总；公共 API 都有带单位的 JSDoc）。在编辑器里跳转，或直接读对应文件。
2. **API 索引**：`{{engine}}/docs/api/index.md`（每个模块的导出和一句话说明，`nova docs` 生成）。
3. **示例索引**：`{{engine}}/docs/api/examples.md`（`examples/` 和 `demos/` 每个项目做什么）；示例本身可运行，是首选的写法参考。三维场景用 Three.js 风格 API，与 Three.js 的差异见 `{{engine}}/docs/api/three-differences.md`。
4. **任务指南与第三方组件**：`{{engine}}/docs/howto/README.md`（怎么做某件事：黄金图、录像、打包、超分、Slang、性能、设备被移除……）；`{{engine}}/docs/third-party/README.md`（V8、Slang、Streamline 等依赖的速查，对应引擎锁定的版本）。
5. **模块说明**：`{{engine}}/docs/architecture/<模块>.md`（render、physics、nav、anim、audio、ui、input、ctl…）。`{{engine}}/AGENTS.md` 是引擎总览。
6. **错误码**：日志和异常里的 `NV-XXX-NNNN` 在 `{{engine}}/docs/errors.md`，带修复建议。

## 约定

- 单位：米、秒、弧度；光用物理单位（方向光默认 3 勒克斯，点光和聚光灯是坎德拉）。
- 脚本里不要弹对话框、不要阻塞等待；错误抛异常或写日志。
- 随机数用 `random`（带种子，回放可复现），不用 `Math.random`；固定步长逻辑放 `onFixedUpdate`（60 Hz），显示放 `onFrame`。
- 输入：`input.isDown/wasPressed`、`input.gamepad(i)`、`input.actions`（动作映射，与设备无关）、`input.lockMouse(true)`；退出用 `quit()`。
- 只写能抓住真实故障的最少测试；改动后跑 `nova check` 和相关测试即可。
