# AGENTS.md：{{name}}（nova 游戏项目）

用 `nova` 引擎（模板 `{{template}}`）写的游戏，脚本是 TypeScript，着色器是 Slang。引擎仓库：`{{engine}}`；下面的 `nova` 是 `{{engine}}/nova.cmd`（等价于 `python {{engine}}/tools/nova.py`）。每个命令的最后一行 stdout 是 JSON 摘要，进度在 stderr；退出码 0 成功，1 运行错误或类型错误（`nova check`），2 测试、回放或黄金图失败，3 指标未达标（`nova bench`、`nova review --strict`），4 环境不满足，5 用法错误。

## 开放创作与真实执行

唯一现行计划见 [引擎路线]({{engine}}/docs/roadmap-look.md)。项目决定题材、风格、布局、内容与玩法，引擎不预置图片或成品预期。`nova brief <项目> "用户原话"` 默认只记录原话，用户要求、模型假设、能力和证据分开填写。`--check` 只检查结构。没有必选配色、七机位、L0–L9 或默认 FPS 目标。历史领域方法仅在显式 `--guidance domains` 或 `--domain` 时启用。

尽早使用 `nova check`、`nova run` 和 `nova ctl` 做出可操作版本，记录首次运行和最终交付。项目自行选取机位与检查，v2 截图计划允许自定角色。需要时查 [可选视觉方法]({{engine}}/docs/look/README.md)。不把统计当盲评，不假造未执行结果。公共接口与 `extensions` 允许自由扩展，资源和模型适配器可替换，画质档固定且不自动降档。


**集中门禁：** `nova gate <项目> --shots <批次>/shots.json` 串起简报、机位和客观诊断、资产体检、运行态图层、`review` 和 `bench`；仅在有同域授权照片统计时加 `--cohort`，无阈值时不能宣称画质已通过盲评。

**[{{engine}}/docs/howto/top-quality-and-performance.md]({{engine}}/docs/howto/top-quality-and-performance.md)**：本项目已经按它设好默认值（三维模板：`nova.json` 的 `render` 写 `"mode": "raster", "upscaler": "taa", "preset": "high"`，`main.ts` 在场景建好后调 `applyQuality(renderer, "auto", scene)`；`auto` 固定解析到 `high`，不按显卡自动降档；物理天空 + 太阳阴影 + GI + AO + 反射 + 泛光）；往里加内容时保持这几点：相同的东西用 `InstancedMesh`、材质写物理参数（`metalness`/`roughness`/`clearcoat`）、地面 `receiveShadow` 和物体 `castShadow`、随机数用 `random`、每帧不要 `new Vector3` 和不要创建网格/材质/贴图。**交付前跑 `nova review <项目>`，把 error 和 warn 清零**：它指出哪个 pass 最慢、哪里画面会丑，并给出可抄的修法。

## 项目布局

- `nova.json`：`name`、`entry`（入口脚本）、`window`；可选 `golden`（黄金图）、`render`（渲染设置，如 `"mode": "pt"`）、`sim`、`package`。
- `src/main.ts`：入口。显示和输入放这里；**游戏规则放在不依赖渲染的文件里**（如 `src/game.ts`），这样测试、回放和 `nova sim` 能直接跑它。
- `tests/*.test.ts`：`nova test` 的测试（`import { describe, it, expect } from "nova/test"`）。`replays/*.json`：带断言的输入回放。`shaders/*.slang`：自己的着色器。`assets/`、`ui/`（`.rml`）：资源和界面。
- `tsconfig.json` 继承 `{{engine}}/lib/tsconfig.base.json`（`"nova"` 指向 `{{engine}}/lib/nova`）。`.nova/` 是缓存、日志、截图，不要提交。

## 命令

| 命令 | 作用 |
|---|---|
| `nova check <项目>` | 类型检查（有错误时退出码 1，给出 file:line）。改完代码先跑它 |
| `nova review <项目> [frames=120] [--strict]` | 评审：静态扫描 + 无头运行，找慢和丑（超预算的 pass、上千个独立 Mesh、没设 `traced = false` 的变化实例、没调 `applyQuality`、没有天空/阴影、`Math.random`、每帧分配、大贴图、缺测试/黄金图），每条给 id、严重度、原因和可抄的修法；最后一行 JSON |
| `nova run <项目> [key=value...]` | 运行。无窗口截图：`headless=1 frames=60 autoshot=30`（截图在 `.nova/shots/`）；`seed=1` 确定性；`input=replays/x.json` 重放输入；`mode=hybrid\|pt\|reference` 渲染模式 |
| `nova trial <项目> --replay FILE [--final]` | 可选的本地玩法验证，使用项目自己的回放记录首次候选和交付版本，详见 ADR 0076 |
| `nova test <项目> [--filter X] [--golden]` | 项目的测试；`--golden` 对比 `golden/default.png`（`--update-golden` 重新生成） |
| `nova ctl --project <项目> <方法> [key=value]` | 控制**正在运行**的游戏（先在后台启动 `nova run <项目>`，没有运行时 `result:"not-running"`，退出码 4）：`screenshot`、`eval code="..."`、`param.list`、`set 名=值`、`time.pause/step`、`perf.get`、`log.tail`、`state.hash`。`nova ctl list` 列出全部 |
| `nova record <项目> frames=N` | 确定性录像：PNG 序列、连续帧拼图 `contact.png`、`video.mp4` |
| `nova sim <项目> --runs=100` | 无画面批量模拟（游戏用 `sim.report({...})` 报告指标） |
| `nova package <项目> --verify` | 打包成可发行文件夹 |

**开发闭环**：`nova run <项目>`（后台）→ `nova ctl screenshot` 看画面（只用引擎截图，不截桌面）→ `nova ctl eval` / `set` 操作和调参 → `nova ctl log.tail`、`perf.get` 看数据。可复现的流程写成回放（`replays/*.json`，带 `checks` 断言）。

**`nova run` 不做类型检查**：写错导出名运行时只表现为 `TypeError: Cannot read properties of undefined`（`NV-SCRIPT-0003`），所以每次改完先 `nova check`。迭代的最短一遍：`nova check <项目>` → `nova run <项目> headless=1 frames=130 autoshot=120`（截图 `.nova/shots/f0120.png`，**打开图看**；去掉 `headless=1` 会开真实窗口，那里才有 DLSS）→ 调整 → 重复。无头运行的 `upscaler=auto` 选 FSR，比窗口里的 DLSS 略软，性能数字以 `nova bench <项目> windowed=1` 为准。

调试开关：`param("名字", 初值, { min, max })` 注册的值可以用 `nova ctl set 名字=值` 改；渲染器自动提供 `render.mode`、`render.debug`（`normal`、`albedo`、`depth`、`ao`、`gi`…，`off` 关闭）、`render.gi/ao/ssr/fog` 等，`nova ctl param.list` 看全部。把对象挂到 `globalThis` 才能被 `ctl eval` 访问；`registerState("名", () => 状态)` 纳入 `state.hash`（确定性检查）。

## 查 API

1. **类型和 JSDoc 就是文档**：`import { ... } from "nova"` 的全部导出在 `{{engine}}/lib/nova/`（每个模块一个文件，`index.ts` 汇总；公共 API 都有带单位的 JSDoc）。在编辑器里跳转，或直接读对应文件。
2. **API 索引**：`{{engine}}/docs/api/index.md`（每个模块的导出和一句话说明，`nova docs` 生成）。
3. **示例索引**：`{{engine}}/docs/api/examples.md`（`examples/` 和 `demos/` 每个项目做什么）；示例本身可运行，是首选的写法参考。三维场景用 Three.js 风格 API，与 Three.js 的差异见 `{{engine}}/docs/api/three-differences.md`。
4. **任务指南与第三方组件**：`{{engine}}/docs/howto/README.md`（怎么做某件事：黄金图、录像、打包、超分、Slang、性能、设备被移除……）；`{{engine}}/docs/third-party/README.md`（V8、Slang、Streamline 等依赖的速查，对应引擎锁定的版本）。
5. **模块说明**：`{{engine}}/docs/architecture/<模块>.md`（render、physics、nav、anim、audio、ui、input、ctl…）。`{{engine}}/AGENTS.md` 是引擎总览。
6. **错误码**：日志和异常里的 `NV-XXX-NNNN` 在 `{{engine}}/docs/errors.md`，带修复建议。最常遇到的三个：写错 import 名或路径是 `nova check` 的 `TS2724`/`TS2305`（"has no exported member ... Did you mean ..."，照提示改名字；所有导出在 `{{engine}}/docs/api/index.md`）或 `TS2307`（文件路径错）或运行时 `NV-SCRIPT-0001/0002`；忘了 `await`（`GLTFLoader.loadAsync`、`fetch` 等）是 `nova check` 的 `TS2339`（`Property 'scene' does not exist on type 'Promise<...>'`）；用了已 `dispose()` 的对象是 `NV-HANDLE-0001`（日志里有对象类型和创建位置），没 `dispose()` 的是 `NV-LEAK-0001`。

## 约定

- 单位：米、秒、弧度；光用物理单位（方向光默认 3 勒克斯，点光和聚光灯是坎德拉）。
- 脚本里不要弹对话框、不要阻塞等待；错误抛异常或写日志。
- 随机数用 `random`（带种子，回放可复现），不用 `Math.random`；固定步长逻辑放 `onFixedUpdate`（60 Hz），显示放 `onFrame`。
- 输入：`input.isDown/wasPressed`、`input.gamepad(i)`、`input.actions`（动作映射，与设备无关）、`input.lockMouse(true)`；退出用 `quit()`。
- 只写能抓住真实故障的最少测试；改动后跑 `nova check` 和相关测试即可。
