# 新建项目并迭代：new → check → run → ctl

## 目标

从零得到一个能运行的 nova 游戏项目，并按"改代码 → 类型检查 → 运行 → 看截图和数值"的闭环迭代。全程不截桌面，只用引擎自己的截图。

## 前置

- 引擎已构建（`build/dev/bin/nova.exe` 存在；没有就 `nova build`）。下文的 `nova` 是仓库根的 `nova.cmd`（等价于 `python tools/nova.py`）。
- **新项目放在仓库外**（AGENTS 规则 8：不提交临时游戏项目）。
- 每个命令的最后一行 stdout 是 JSON 摘要，进度写 stderr。退出码：0 成功，1 运行错误，2 检查/测试/回放失败，4 环境不满足，5 用法错误。

## 步骤

```text
nova new D:/work/mygame --name mygame
nova check D:/work/mygame
nova run D:/work/mygame headless=1 frames=3
```

1. **确定需求**。入口只注册空帧循环，项目自行决定是否渲染以及使用的技术。读生成的 `AGENTS.md`。默认行为不代表最佳方案。按需使用 `nova brief` 记录原话。在实现画面输出后再做截图验证。旧版空白命令 `nova new blank <目录>` 仍可用。
2. **类型检查**：`nova check <项目>`。失败时 stderr 每行是 `文件:行:列: error TSxxxx: 消息`，退出码 1。每次改完代码先跑它。
3. **运行**：`nova run <项目> [key=value...]`。常用选项（来自 `engine/app/src/options.cpp`）：`headless=1`（不开窗口）、`frames=N`（跑 N 个模拟帧后退出）、`autoshot=N`（第 N 帧截图后退出）、`seed=1`（确定性）、`hot=0|1`（热重载，默认开）、`fps=N`、`res=1280x720`、`mode=raster|hybrid|pt|reference`。不带 `headless=1` 会开真实窗口；不带 `frames`/`autoshot` 会一直运行到窗口关闭或 `nova ctl quit`。
4. **后台运行并遥控**。给 `ctl` 用的游戏要在后台跑（Bash 工具的 `run_in_background`，或 `&`）：

   ```
   nova run D:/work/mygame headless=1 frames=2000 &
   nova ctl --project D:/work/mygame time.get
   nova ctl --project D:/work/mygame eval code="spinner.angle"      # 对象要挂在 globalThis 上
   nova ctl --project D:/work/mygame set cube.speed=3               # param.set 的简写
   nova ctl --project D:/work/mygame screenshot                     # → <项目>/.nova/shots/ctl-0001.png，然后看这张图
   nova ctl --project D:/work/mygame time.pause                     # 画面保持，模拟帧不再增加
   nova ctl --project D:/work/mygame time.step frames=5             # 精确前进 5 帧后保持暂停
   nova ctl --project D:/work/mygame state.hash                     # 登记过 registerState 的状态哈希
   nova ctl --project D:/work/mygame time.resume
   nova ctl --project D:/work/mygame quit
   ```

   `nova ctl list` 列出全部方法（`eval`、`screenshot`、`capture`、`input.send`、`input.replay`、`time.pause/resume/step/scale/get`、`param.list/get/set`、`perf.get`、`log.tail`、`reload`、`state.hash`、`scene.*`、`graph.get`、`quit`）。渲染器自动提供 `render.*` 参数（`render.mode`、`render.debug`、`render.gi` 等），`nova ctl param.list` 看全部。
5. **热重载**：游戏运行中直接保存 `.ts`、`.json` 或 `.slang` 文件，约 0.1 秒内替换脚本/着色器，不用重启。打包失败（语法错误）时保留旧脚本继续跑。想让 ctl 能看到的东西：`(globalThis as any).x = x`，数值开关用 `param("名", 初值, { min, max })`，需要进确定性哈希的状态用 `registerState`。
6. **AI 的迭代循环**：改代码 → `nova check` → `nova run ... headless=1 frames=N autoshot=K` 或后台运行 + `ctl screenshot` → **打开截图看** → `ctl eval`/`perf.get`/`log.tail` 查数值 → 稳定后写成测试或回放（见 [screenshots-goldens-and-flip.md](screenshots-goldens-and-flip.md)、[record-video-mp4.md](record-video-mp4.md)）。只验证改动的那条路径，完整验收留到阶段末。

## 后台执行与取回

```
nova job D:/work/mygame candidate-1 package --verify
nova job D:/work/mygame candidate-1 status
nova job D:/work/mygame candidate-1 wait 30
```

- `ID` 用 1–64 个小写字母、数字、`-` 或 `_`，首字符用字母或数字。支持 `check test record review trial package shots bench`，项目参数只写一次。仅用于可信项目。`wait` 默认等 30 秒，上限 3600 秒。超时返回 `running`，退出 0 表示查询成功，不是任务通过。只有 `finished` 才有命令的退出码、`outcome` 和 `report`。进度看 `tail`、`progress_age_s` 和录制时的 `captured_frames`。
- `.nova/jobs/job-ID/` 留存命令、进度、标准输出与结果。`elapsed_s` 是执行时间；`ready` 是报告写好时间；`pickup_s` 是从报告写好到第一次观察完成的秒数，不代表模型思考时间。命令行和日志会保留，不传秘密。录制媒体在该 ID 下；普通发行目录会被之后的打包更新，需要保全的副本另存项目外。
- 相同项目、工作目录、ID、参数只取回原任务，不检查源码变化。修改后另起 ID。同一项目同时只允许运行一个 `job`，不要另开直接命令写同一项目。`interrupted` 表示执行者消失且无完成回执，先核对残留进程与文件，再决定是否用新 ID；不会自动续跑或重复打包。

## 怎么确认成功

- `nova check` 最后一行 `{"nova":"check","result":"ok","exit":0,"errors":0,...}`。
- `nova run ... frames=N` 的摘要里 `"result":"ok"`、`frames` 等于 N、`script.faulted:false`（无脚本异常）、`validation.errors` 为 0。
- 热重载：`.nova/logs/latest.jsonl` 里出现 `hot reload complete in N ms`，运行结束摘要的 `script.loads` 变成 2（实测，1 次初始加载 + 1 次重载）。
- `ctl screenshot` 返回的 `path` 存在，打开能看到预期画面；`ctl eval` 返回的数值与预期一致。
- `nova test <项目> --filter "IK anchor"` 按名称选取项目 TS 测试。看 `ts.passed`、`ts.failed`、`ts.skipped`；找不到测试文件（`discovery`）、没有匹配或全部跳过（`selection`）都不是通过。默认空白项目没有测试，按实际需求添加。
- 无窗口测试不能启动项目指定的 DLSS 时，保留启动失败。只验证逻辑可显式用 `nova test <项目> --test-upscaler taa` 或 `off`，仅这次启动生效。检查 `test_upscaler_override` 和 `ts.startupUpscaler` 是否一致。这不是每个渲染器的实际路径，更不是原画质验证；黄金图不接受覆盖。另用有窗口实机和 `nova inspect graphics <项目>` 确认实际画质。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| `nova check` 退出码 1，`TS2322` 之类 | 类型错误 | 按 stderr 的 `文件:行:列` 修 |
| `nova check` 报 `NOVA-TSCONFIG` / entry 不存在 | tsconfig.json 缺失或 nova.json 的 `entry` 写错 | 用 `nova new` 生成；不要直接对 `templates/*` 跑（含 `{{engine}}` 占位符，坑 39） |
| `nova ctl` 摘要 `result:"not-running"`，退出码 4 | 游戏没在运行，或 `--project` 目录不对（管道名在 `<项目>/.nova/ctl.json`） | 先后台启动游戏；确认 `--project`；Shipping 包和 `ctl=0` 没有 ctl |
| `ctl eval` 返回 `null` 或报未定义 | 对象不在全局作用域 | 挂到 `globalThis`；`renderer` 用 `__novaRenderer`（坑 60） |
| 改了 `param(...)` 的初值热重载后没变化 | 参数值跨热重载保留 | 用 `nova ctl set 名=值`，或重启 |
| 往 `saves/` 写存档导致脚本反复重载 | 项目内 `.json` 变化触发热重载（坑 91） | 开发时写 `.nova/saves/…` 或加 `hot=0` |
| 无头跑得很快，动画/事件时机与黄金图不同 | `nova run` 无头用真实 `time.delta`，测试和黄金图用固定 1/60 s（坑 74） | 要可复现就加 `seed=1`；`nova record` 自带 |
| 性能数字越测越慢 | 没带 `seed=1`，时间步长死亡螺旋（坑 34） | 测性能用 `nova bench`（总带种子） |
| 终端挂住不返回 | 没 `headless=1` 开了窗口，或没给 `frames` | 脚本里始终 `headless=1 frames=N`（坑 52） |

## 相关文档

- [docs/architecture/app.md](../architecture/app.md)（运行选项、摘要字段）、[ctl.md](../architecture/ctl.md)（协议、方法表、时间与确定性）、[script.md](../architecture/script.md)（热重载细节）、[pitfalls.md](../architecture/pitfalls.md)
- 示例：`examples/04-ctl-closed-loop`（闭环完整例子）、`examples/03-hot-reload`、`templates/AGENTS.md`
- 第三方：[v8](../third-party/v8.md)、[js-toolchain](../third-party/js-toolchain.md)、[slang](../third-party/slang.md)、[sdl3](../third-party/sdl3.md)

本地回放可用 `nova trial <项目> --status` 查询失败断言和交付状态。回放修订可继续运行并保留原历史，见 [回放证据指南](trial-evidence.md)。

## 在玩家机位检查场景图文与提示

`new PlaneGeometry` 延用顶边 V=1。图片首行在上时，从 `+Z` 看正面用 `PlaneGeometry.image(宽米, 高米)`。不改图片、不再翻 UV。要让两面都能读，分别布置正面朝外、避免共面的两个面片；双面材质的背面会镜像。

```ts
const panel = new Mesh(PlaneGeometry.image(2, 1), new MeshBasicMaterial({ map }));
scene.add(panel);
// 从实际机位 render 之后，移动对象之前：
const axes = renderer.imageAxes(panel);
console.log(axes?.u.x, axes?.v.y, axes?.mirrored);
input.actions.bind("use", ["F", "pad:x"]);
const prompt = () => input.actions.sources("use").join(" / ");
// 以 prompt() 生成提示；同一动作由 input.actions.pressed("use") 触发。
```

在 `nova inspect scene <项目>` 里也能看 `imageAxes`（首三角形）。右是 +x，下是 +y。应正读的图文看 U 是否向右、V 是否向下；双轴都反时 `mirrored` 仍为 false。可将项目自己的判据放进回放。检查其他三角形用 `renderer.imageAxes(mesh, triangle)`；`null` 不是通过。只分析普通刚体 Mesh 的 Basic/Standard 系列主贴图，含 UV 通道、重复缩放和旋转，取投影三角形重心处的局部方向，不判断包裹、裁切、遮挡、字形或自定义着色器。用 `inspectPixel` 核对不透明物体身份，再看实际截图。切换设备或改键后重新读取按钮来源，图标和本地化由项目决定。

## 定位近景破面、翻面和异常着色

运行项目后 `nova inspect scene <项目> offset=0 limit=10 audit=true`。按对象 `id`、`name` 和 `geometry` 定位，`audit` 记录每类问题的数量、第一处位置 `first`（从 0 开始）及单位 `unit`（顶点或三角形）。默认不扫描；大模型先缩小页大小，或生成后、上传前直接在测试里用 `auditGeometry(mesh.geometry)`。一次查询只对本页每份几何扫描一次，不跨帧缓存。

- 先看 `layoutErrors`，布局错时不继续读三角形。`channels` 为参与检查的存储通道；烘焙缓冲可能填默认值，不能据此推断原文件有哪些属性。`invalidIndex` 按问题三角形计；位置、法线、切线、UV0 的非法值按顶点计。`invalidTangent` 包含零向量、非 ±1 符号、与法线明显不垂直。
- `opposedNormals` 是几何法线与三顶点法线之和反向的三角形数，结合 `normalsCompared` 看覆盖量。法线缺失、无效或相互抵消时不能证明方向。`degenerate` 是相对于边长的退化面，`collapsedUv` 是非退化面上 UV0 面积为零。某些折叠、双面着色、故意共用 UV 也会触发，不要一键翻转或当成画质分数。
- `attributes` 来源为普通网格，`baked` 为烘焙缓冲，`bindPose` 只看变形前的数据。局部诊断不含对象/实例镜像、光照、着色器、虚拟页和最终 GPU 形变。看实际机位，必要时像 `tests/projects/p7-render/tests/character-contact.test.ts` 一样读回已渲染的蒙皮顶点。
