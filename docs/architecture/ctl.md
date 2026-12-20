# ctl、输入回放、确定性与测试

模块：`engine/ctl`（层级 11，命名管道服务）、`engine/input`（层级 9，输入事件 JSON、录制、回放）；时间控制和请求分发在 `engine/app/src/run.cpp`；脚本侧在 `lib/nova/{debug,input,random,test,debugdraw}.ts`；命令行在 `tools/nova_tools/cmd_{ctl,test,record,bench}.py`。

## ctl 协议

- JSON-RPC 2.0，每行一个 JSON 对象；传输是命名管道 `\\.\pipe\nova-<pid>`，管道名写在 `<项目>/.nova/ctl.json`。只接受本机连接。Debug/Dev 完整可用，Profile 只读（只允许 screenshot、capture、perf.get、graph.get、log.tail、state.hash、time.get、scene.*、param.list/get），Shipping 不开启。`ctl=0` 关闭。
- 管道线程只负责分行和等待；请求交给游戏线程，在每个主循环迭代开头处理（所以一次调用至少等一个循环，约 16 ms）。`screenshot`、`capture`、`time.step` 要等对应帧跑完才返回。
- 错误：`{"error":{"code":-32601|-32602|-32000,"message":...,"data":{"code":"NV-CTL-0001"}}}`。
- 客户端：`nova ctl [--project <dir>] <方法> key=value ...`（`nova ctl list` 列出全部方法）；Python 里用 `tools/nova_tools/ctl_client.py` 的 `CtlClient`；也可以直接连管道。

方法（脚本相关的由 `lib/nova/debug.ts` 的 `__nova.ctl` 分发，其余在 C++）：

| 方法 | 参数 | 返回 |
|---|---|---|
| `eval` | `code` | 全局作用域（间接 eval）执行结果，序列化为 JSON；游戏要把对象挂在 `globalThis` 上 |
| `screenshot` | `path?`（不带扩展名或 .png，相对项目目录） | `{path, exr?}` |
| `capture` | `frames, every, path?` | `{contact, cells}`：从下一个模拟帧起，每 `every` 帧截一张，共覆盖 `frames` 帧，拼成一张带帧号标注的图 |
| `input.send` | `events` | 事件在下一模拟帧生效 |
| `input.replay` | `file` | 从当前帧开始播放回放文件 |
| `time.pause/resume/step/scale/get` | `frames` / `value` | `{frame, paused, scale, deterministic}`；`step` 自动暂停并在跑完指定帧数后返回 |
| `scene.dump` / `scene.query` | `root?, depth?` / `name\|type\|tag` | 通过 `debugScene.register` 登记的对象；P4 起改为真实场景图 |
| `param.list/get/set` | `key, value` | 通过 `param()` 注册的参数（带类型和范围检查）。命令行简写 `nova ctl set <名>=<值> ...`。第一个 `Renderer` 自动登记 `render.*`：`render.mode`（raster/hybrid/pt/reference）、`render.debug`（调试视图名，`off` 关闭）、`render.denoiser`、`render.scale`、`render.exposure`、`render.gi/ao/ssr/fog/rtShadows/rtReflections/rtGi/taa/autoExposure/frustumCulling`、`render.reflectionBounces`（镜面套镜面的段数，0 关闭）、`render.pt.bounces/accumulate`、`render.post.<效果名>`；脚本直接改 `renderer.*` 后，参数在下一帧跟上（`param.list` 最多晚一帧） |
| `perf.get` | | CPU 分段、每个 pass 的 GPU 耗时（和同一帧的 `gpu_ms` 总时间）、显存、内存、GPU 对象数 |
| `graph.get` | | 所有 `RenderGraph` 及其 pass |
| `log.tail` | `n?, level?` | 最近的日志记录 |
| `reload` | `what: ts\|shaders\|assets\|all` | 手动热重载（`assets`：原地重载已加载的贴图、模型、声音，不重跑脚本） |
| `state.hash` | | `{hash, frame, states}`：`registerState` 登记的状态 + 帧号 + `nova.random` 状态的 FNV-1a 64 位哈希 |
| `quit` | | 正常退出 |

## 时间与帧

- **循环帧**（内部，用于 GPU 围栏和包号）与**模拟帧**（`time.frame`、`frames=`、`autoshot=`、`shots=`、回放帧号）是分开的。暂停时循环照常运行、窗口保持显示上一幅画面（`FramePacket.hold`：不清屏不执行命令，只重新呈现），模拟帧不增加；`time.step` 让模拟帧前进指定数量。
- 脚本看到的 `time.delta`：非确定性模式下是真实帧间隔乘 `time.scale`（上限 0.25 s）；确定性模式固定 1/60 s。

## 确定性（PLAN §3.10）

`seed=N`、`deterministic=1` 或 `input=<回放>` 任意一个都开启确定性模式：固定 1/60 s 步长；`Math.random` 和 `Date.now` 被带种子/按帧推进的实现替换；`nova.random`（`Random` 类，xoshiro128**）用同一个种子。`state.hash` 在退出时写进摘要 `state_hash`。保证范围：同一构建、同一机器、同一种子、同一输入回放 → 同一个状态哈希；渲染结果不保证逐像素一致（但黄金图要求 FLIP ≤ 0.01）。

## 输入与回放

事件：`{"type":"key","key":"Right","down":true}`、`mouse_move {x,y}`、`mouse_button {button,down,x,y}`、`wheel {x,y}`；键名是 SDL 键名（不区分大小写）。脚本读取 `input.isDown/wasPressed/wasReleased/mouse/onEvent`。

回放文件（`schemas` 之外的格式说明）：

```json
{ "version": 1, "seed": 7,
  "events": [ { "frame": 10, "type": "key", "key": "Right", "down": true } ],
  "checks": [ { "frame": 60, "eval": "square.x", "equals": 404 } ] }
```

`frame` 是脚本第一次看到该事件的模拟帧（从 1 开始）；`checks` 在该帧的脚本回调之后求值并与 `equals` 做 JSON 相等比较，失败写 NV-CTL-0002 日志，退出码 2（摘要 `result: "replay-failed"`，`replay.results` 列出每条断言）。没有 `frames=` 时，回放跑到最后一个事件/断言所在的帧就退出。`record-input=<文件>` 录下脚本实际看到的事件（含 ctl 注入的），可直接当回放用。

## 截图与拼图

`shots=起始:结束:间隔`（模拟帧，含两端；0 表示第一帧）按间隔截图，结束时在 `.nova/shots/contact.png` 生成拼图：4×4 这样的网格（列数 = ⌈√张数⌉，格宽 1920/列数，限制在 96–480 px），每格左上角用内置 5×7 点阵字体标注 `F<帧号>`。`nova record <项目> frames=N` 在其基础上把每一帧复制到 `.nova/record/frame-NNNN.png`，再生成 `video.mp4`（H.264，由 `nova_mp4.exe` 用 Windows Media Foundation 编码，源码 `tools/mp4`；PATH 上有 ffmpeg 时改用它）。

## 性能数据

每个 pass 的 GPU 时间来自 D3D12 时间戳：`RenderGraph.execute` 在每个 pass 前记一个标记（`native.gpuPassBegin`），引擎再加上 `engine: clear` 和 `engine: copy to swap chain` 两个 pass。相邻两个 pass 的计时查询首尾相接（新 pass 的开始先于上一个 pass 的结束写入），所以 pass 之和等于帧总时间；渲染器把整帧时间报告给 GPU 层，`perf.get` 取**同一帧**的两个数。CPU：`script`（脚本回调）、`render_thread`（录制和提交）。

## 测试

- `nova test`：C++ 单元测试 + 库自带的 TS 测试（`tests/projects/lib-tests`）。
- `nova test <项目> [--filter 文本]`：把 `tests/**/*.test.ts` 打包成入口，在引擎里无窗口运行；用 `nova/test` 的 `describe/it/expect/nextFrame`；通过 ctl 取回报告，失败项带 TS 行号，退出码 2。
- 黄金图：项目的 `nova.json` 写 `"golden": {"frame": 30, "flip_max": 0.01}`，参考图是 `golden/default.png`；`nova test <项目> --golden` 用 `seed=1` 无头运行、取该帧截图、用 NVIDIA FLIP（`build/<配置>/bin/nova_flip.exe`，源码 `tools/flip`）比较平均误差，超限退出码 2 并写热力图 `.nova/golden/diff.png`；`--update-golden` 重新生成参考图。不带项目时检查所有声明了 `golden` 的示例。
- `nova bench <项目> runs=3 frames=300`：无头不限帧率，前 8 帧预热不计，输出 CPU/GPU 帧时间 p50/p95/p99、各 pass 中位耗时、显存；追加到 `.nova/bench/history.jsonl`；`nova.json` 的 `"bench": {"gpu_ms_p95": 2.0}` 超限时退出码 3。

## 调试绘制

`DebugDraw`（`lib/nova/debugdraw.ts`）收集线段（`line`、`box`、`sphere`、`axes`），`render(target, viewProj?)` 用一个计算着色器（`lib/shaders/debugdraw.slang`）画进纹理；不给矩阵时坐标是像素。在 `RenderGraph` 里用 `.custom("debug lines", () => debug.render(canvas))` 放在 present 之前。

## 已知限制

- 手柄、动作映射、鼠标锁定、`quit()` 已有，见 [input.md](input.md)。
- `screenshot` 的 `debug` 参数（调试视图）在 P4 的渲染层加入后才有意义；`hdr` 只在 `hdr=on` 运行时额外输出 EXR。
- `scene.*` 目前基于手动登记的对象；P4 起读取真实场景图。
- 暂停期间调用 `capture` 会一直等到模拟继续（它按模拟帧计）。

## 可编辑参数（v3.8.2）

`param("speed", 5)` 返回 `Param<number>`，布尔和字符串初值也推导为相应可编辑类型。`param<"low" | "high">("mode", "low")` 可让项目代码保留联合约束，ctl 仍只验证原始类型与数值范围。参数单位由项目在 description 中公开。

初值、脚本赋值和 ctl 赋值均检查原始类型、有限数字及已声明范围。错误初值不会残留注册，可修正重试。同名同类型返回既有对象及值，同名不同类型失败。重复注册不覆盖范围。热重载仍恢复符合新范围的旧值。min/max/step 元数据有效性和运行时字符串 choices 约束仍开放。见 [ADR 0111](../decisions/0111-editable-parameter-types.md)。

v3.12.1 的回放断言独立使用脚本 `replay.check`，成功返回单字段 `{value}`，失败返回 `{error}`，不调用观察用的 `toPlain`。替换控制钩子的项目应保留这一协议。进程 `replay.protocol=1` 记录累计计划、排队和执行计数；运行中换回放不抹去前一次未执行部分。详见 [ADR 0119](../decisions/0119-replay-value-evidence.md)。
