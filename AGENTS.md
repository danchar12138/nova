# AGENTS.md：nova 引擎 AI 开发指南

## 先读这个

- **画质 = 渲染设置 + 内容方法。** 三维项目在搭场景前，先用 `nova brief <项目> "用户原话"` 展开领域、机位、分层和必做项，审查推断再 `nova brief <项目> --check`。从 [视觉工作台](docs/look/README.md) 选算子；按 L0–L9 施工，用 `nova shots → nova look → nova explain` 对照灰模、区域证据和修法，最后跑性能与黄金图。不要把照片统计当盲评结论。
- **要用本引擎做一个游戏（只有仓库路径和一句点子）？** 三步：① `nova new 3d|third-person|fps|2d|sim <目录>` 起步（三维模板第一次运行就是物理天空、阴影、GI、AO、反射、泛光，DLSS/混合光追按显卡自动选）；② 读 **[docs/howto/top-quality-and-performance.md](docs/howto/top-quality-and-performance.md)**（默认就做出顶级画质和良好性能的清单：设置、模式选择、帧预算、验证办法）；③ 迭代时 `nova check` → `nova run` → `nova ctl screenshot` 看图，交付前 `nova review <项目>`（找慢和丑，给出修法）。新项目里的 `AGENTS.md` 是同样内容的项目版。
- **定版计划书：[docs/PLAN.md](docs/PLAN.md)。** 它是最终目标和验收依据，正文冻结、不得修改（规则见 PLAN §1.6）。
- **当前阶段：P15（见 PLAN §12.18），发布版本 v1.0.0，维护版 v1.0.1。** P0–P15 已验收（`docs/acceptance/P00.md` … `P15.md`）。所有阶段完成；之后的工作是维护和按用户需求扩展。
- **要做某件事时先查任务指南：[docs/howto/](docs/howto/README.md)**（新建与迭代、黄金图、录像、打包、素材、玩法配方；超分与帧生成、渲染模式、Slang、虚拟几何体、性能、设备被移除怎么查）。**用到第三方组件（V8、Slang、Streamline/DLSS、FidelityFX、NRD、DirectStorage、Jolt 等）出问题时先查 [docs/third-party/](docs/third-party/README.md)**：每篇对应 `third_party/VERSIONS.md` 锁定的版本，`nova lint` 保证二者同步；升级依赖必须同步改文档。**还没做到的功能和 ADR 推迟项的现状见 [docs/known-gaps.md](docs/known-gaps.md)。** **当前开发路线：[docs/roadmap-look.md](docs/roadmap-look.md)（真实级画质与 AI 高水平上手，V1–V9）。**
- 当前阶段的范围和验收项见 PLAN §12。不要提前实现后续阶段的功能，除非当前阶段依赖它。

## 授权（ADR 0001、ADR 0004）

用户授予 AI 最高的项目开发者角色：自行理解计划书、按最高质量标准实现、自主决策，**不需要确认任何事项，也不需要事先告知**。**没有阶段签字环节**：`nova accept` 全部通过即视为阶段通过，AI 直接合并到 `main`、打 `pNN-accepted` 标签并进入下一阶段。用户只接收进度汇报（已验证和未验证的内容都要如实说明）。需要管理员权限的系统配置，用户已授权 AI 执行；会话没有权限时给出一条具体命令请用户运行。验收标准不因此放宽。

## 规则

1. **不修改 PLAN.md 正文。** 计划书没规定的实现细节写成 ADR（`docs/decisions/NNNN-标题.md`，模板 `0000-template.md`）。发现计划书有事实错误时，只在附录 B 追加勘误。
2. **永不阻塞（PLAN D9）**：任何代码路径都不能弹出对话框；错误写进 JSONL 日志，并返回 `Result` 或抛出带错误码的异常。
3. **文本即真相（PLAN D1）**：不引入只能用 GUI 编辑的状态或二进制项目文件。
4. **无特权接口（PLAN D4）**：引擎内置功能只能使用公共 API 实现。
5. **公共 API 必须有 JSDoc（含单位）和可运行示例**，示例同时是黄金图测试。
6. **C++ 和 TS 的分工**按 PLAN §3.3 的五条规则判断。
7. **绝不截取桌面**，只用引擎内部截图。
8. **不提交**日志、截图（黄金图除外）、构建产物、下载的依赖、临时游戏项目。临时测试项目放在仓库外。

## 提交规范

- 分支：每个阶段一个分支 `pNN-<名称>`；验收通过后合并进 `main`，打 tag `pNN-accepted`。
- 提交信息：`[PNN] <模块>: <简述>`。
- 身份：本仓库本地 git 配置使用 GitHub noreply 邮箱，**不要改成真实邮箱**。

## 命令

入口 `nova.cmd`（等价于 `python tools/nova.py`）。每个命令的最后一行 stdout 是 JSON 摘要，进度写在 stderr。退出码：0 成功，1 运行时错误（`nova check` 有类型错误时也是 1），2 测试、回放或黄金图失败，3 指标未达标（`nova bench` 超红线、`nova review --strict` 有发现），4 环境或硬件不满足，5 用法错误。

| 命令 | 作用 |
|---|---|
| `nova fetch [--vendor]` | 初始化子模块并取得预编译依赖：先从仓库里的 `third_party/vendor/<名>.zip`（超过 90 MB 的拆成 `.partNNN`，哈希写在清单的 `vendor_sha256`）解压，没有或哈希不符才下载；`--vendor` 用 `third_party/_downloads` 里现有的内容重写这些归档（不下载） |
| `nova build [--config debug\|dev\|profile\|shipping] [--target X]` | 编译（默认 dev），产物在 `build/<配置>/bin/`。引擎自有代码 `/W4 /WX` |
| `nova lint` | 模块分层、错误码表同步、文本规范（编码、换行）、clang-format（已安装时） |
| `nova doctor [--json]` | 系统、工具链版本、全部 GPU 的 D3D12 能力、HDR、存储自检 |
| `nova docs` | 生成 `docs/errors.md`（来源：`engine/core/include/nova/core/error_codes.def`）、`docs/api/index.md`（`lib/nova` 每个模块的导出和各自 JSDoc 的第一句）和 `docs/api/examples.md`（示例与演示的索引） |
| `nova run [--config X] <项目> [key=value...]` | 运行引擎（含 `inspect=`、`hot=`、`fps=`、`shots=`、`seed=`、`input=`、`record-input=`、`ctl=`；见 `docs/architecture/app.md`），最后一行 stdout 是 JSON 摘要 |
| `nova check <项目>` | 用 tsc 类型检查项目（有错误时退出码 1，并给出 file:line） |
| `nova ctl [--project <dir>] <方法> [key=value]` | 控制正在运行的游戏：eval、screenshot、capture、time.*、param.*、scene.*、perf.get、state.hash…（`nova ctl list`；详见 `docs/architecture/ctl.md`）。`nova ctl set <名>=<值> ...` 是 `param.set` 的简写；渲染器的设置是参数 `render.*`（`render.mode=pt`、`render.debug=normal`、`render.gi/ao/ssr/fog/rtShadows/...`，`nova ctl param.list` 列出全部） |
| `nova test [<项目>] [--filter X] [--golden] [--update-golden]` | C++ 单元测试、项目的 TS 测试（`nova/test`）、FLIP 黄金图 |
| `nova record <项目> frames=N` | PNG 序列 + 连续帧拼图 + H.264 `video.mp4`（`build/<配置>/bin/nova_mp4.exe`，Windows Media Foundation 编码，源码 `tools/mp4`，不需要 ffmpeg；PATH 上有 ffmpeg 时改用它） |
| `nova shots <项目> [--plan FILE]` / `nova look <图片或截图清单> [--ref 图]` | 固定机位成片、灰模和诊断数据；按区域测量、与参考图做统计对比。见 [标准机位与画质测量](docs/howto/shots-and-look.md) |
| `nova brief <项目> <原话>` / `nova brief <项目> --check` / `nova explain <症状或指标>` | 从一句需求生成视觉简报并检查施工覆盖；从区域分数回查原因和复测办法。见 [视觉工作台](docs/look/README.md) |
| `nova bench <项目> [runs=3] [frames=300] [windowed=1]` | 帧时间分布、各 pass GPU 耗时、显存；`windowed=1` 在真实窗口里运行并报告渲染帧率、显示帧率（帧生成）和 Reflex 延迟 |
| `nova review <项目> [frames=120] [--strict] [--no-run]` | 评审：静态扫描 TS 和 nova.json，再无头运行 N 帧，读帧时间、各 pass 耗时、`accelStats`、显存、验证错误、日志警告和场景统计，报告慢和丑的地方：每条有 id、严重度（error/warn/info）、原因、可抄的修法和文档链接（上千个独立 Mesh、会变化的实例集没设 `traced = false`、没调 `applyQuality`/没有帧预算、4K 不用超分、没有天空和阴影、`Math.random`、每帧 `new Vector3`、大贴图、缺测试/黄金图/回放……）。退出码恒为 0，`--strict` 时有 error 或 warn 为 3；最后一行 JSON。见 `docs/howto/top-quality-and-performance.md` |
| `nova cook <项目> [资源...] [scale=x]` | 把项目里的 glTF（以及源码里写到的 `bench:` 资源）烘焙进 `.nova/cache`；按内容哈希增量，无改动时只做哈希（约 10 ms）；最后一行 JSON 含每个文件的状态和验证发现 |
| `nova package <项目> [--verify] [--soak 秒]` | 打包成可发行的文件夹（`data/game.pak`、预编译着色器、V8 代码缓存、图标版本信息、许可声明）；`--verify` 在干净环境里自检；`--soak` 浸泡测试。见 `docs/architecture/package.md` |
| `nova crash symbolize <crash-*.txt> --pdb <文件或目录>` | 把打包版本的崩溃报告（模块+偏移）用 PDB 还原成函数名和源码行 |
| `nova asset gen <生成器> <request.json>` / `nova asset validate <文件\|目录>` | 素材生成（插件协议）与验证报告，见 `docs/architecture/procgen.md` |
| `nova new <模板> <目录> [--name N]` | 从模板创建游戏项目：`blank`（最小）、`3d`（场景 + 相机 + 参数）、`third-person`、`fps`、`2d`、`sim`（后四个带测试和回放；用法见下面“玩法系统”）。每个新项目都带一份 `AGENTS.md`（项目布局、命令、查 API 的办法） |
| `nova sim <项目> [--runs=100] [--speed=max] [--frames=N] [--jobs=J] [--out=f.json]` | 无画面批量模拟：用种子 1..N 并行跑 N 局，最后一行 JSON 是游戏用 `sim.report({...})` 报告的各项指标的统计（均值、标准差、百分位；布尔的比率；字符串的计数） |
| `nova audit --package <包目录> [--out FILE]` | 依赖与透明度审计：包里每个文件归类（编译自本仓库/开源预编译/§10.3 闭源/数据），检查子模块源码都在；报告默认写 `docs/acceptance/P15-audit.md` |
| `nova build --config asan --target nova_tests` | AddressSanitizer 构建（Dev 优化 + `/fsanitize=address`）；然后运行 `build/asan/bin/nova_tests.exe`（§11.4 的 ASan 单元测试） |
| `nova accept PN` | 在干净克隆中运行该阶段验收套件，生成 `docs/acceptance/P0N.md`（已实现 P0–P15） |

全部命令都已交付（没有 `not-implemented` 的命令）。

**开发闭环（给 AI）**：`nova run <项目>`（后台运行）→ `nova ctl eval/param.set/input.send` 操作 → `nova ctl screenshot` 看画面 → `nova ctl perf.get`、`log.tail` 看数据；可复现的流程写成输入回放（`replays/*.json`，带断言）。参考 `examples/04-ctl-closed-loop`。

**新建游戏项目**（最快的办法是 `nova new <模板> <目录>`；手动创建也可以，项目可以放在任何目录）：需要 `nova.json`（`name`、`entry`、`window`，参考 `examples/01-compute-pattern/nova.json`）、`tsconfig.json`（`{"extends": "<引擎仓库>/lib/tsconfig.base.json", "include": ["src"]}`，路径写绝对路径）、`src/main.ts`（`import { ... } from "nova"`）、`shaders/*.slang`（Slang，参数块规则见 `docs/architecture/gpu.md`）。示例在 `examples/`，每个示例开头有说明。`nova check <项目>` 做类型检查，`nova run <项目>` 运行。

**三维场景（P4）**：`import { Scene, PerspectiveCamera, Renderer, Mesh, MeshStandardMaterial, DirectionalLight, ... } from "nova"`，写法与 Three.js 一致（也可以 `import * as THREE from "three"`，见示例 12）。起点：`examples/05-pbr-spheres`（材质、天空环境）、`07-shadows`（阴影）、`09-slang-material`（自己写 Slang 材质 `SlangMaterial`，含透明）、`16-custom-pass`（自己的后处理 pass）、`14-material-gallery`。渲染器每帧 `renderer.render(scene, camera)`（或 `renderer.setAnimationLoop`）。管线细节见 `docs/architecture/render.md`，与 Three.js 的差异见 `docs/api/three-differences.md`。光照用物理单位（方向光默认 3 勒克斯，点光和聚光灯是坎德拉）；没有 `scene.background` 时背景是黑色；方向光和聚光灯照向 `target`（默认在原点）。

**超分、帧生成、低延迟（P5）**：`nova run <项目> upscaler=auto|dlss|fsr|taa|off quality=dlaa|quality|balanced|performance|ultra framegen=off|2x|3x|4x reflex=on|off`（也可以写在 nova.json 的 `render`）。引擎默认是自研 TAA，不加载 Streamline（`nova new` 的三维模板在 nova.json 里写了 `"upscaler": "auto"`：窗口 + RTX 用 DLSS，其他显卡和无头用 FSR）。DLSS、帧生成、Reflex 只在窗口模式、NVIDIA 显卡上有；FSR 3.1 在任何 D3D12 显卡上。渲染器有 `renderer.ui`（界面层，帧生成会把它与场景分开处理）和 `renderer.frameBudget`（动态分辨率）。示例 `17-upscaling-hud`、`18-dynamic-resolution`；设计见 `docs/decisions/0008-p5-upscaling.md`。`nova doctor` 报告 Streamline 各功能。

**玩法系统（P6）**：`import { Physics, Character, NavMesh, Crowd, Animator, GLTFLoader, UI, AudioSystem, SaveGames, DebugView, sim, random } from "nova"`。
- **起点是模板**：`nova new third-person|fps|2d|sim <目录>`。规则写在 `src/game.ts`（不依赖渲染，测试、回放和 `nova sim` 都直接跑它），`src/main.ts` 只负责显示和输入，`tests/` 是 `nova test` 的测试，`replays/` 是带断言的输入回放（`nova run <项目> input=replays/x.json`）。完整的演示项目是 `examples/24-third-person`。
- **物理**（Jolt）：`new Physics({ autoStep: false })`，`addBody({ shape, motion, ... })`，`addCharacter`，`raycast`，`step(dt)`；`stateHash()` 用于确定性检查。示例 `19-physics`。**角色是物理世界里的一个物体：射线会打到它，射击用 `layerMask` 排除它的图层**（见 fps 模板）。**费用随“醒着的刚体数”增长，不随总数**（见 `docs/architecture/physics.md`）。
- **导航**（Recast/Detour）：`NavMesh.build(triangles, options)`，`findPath`，`new Crowd(nav)` 和 `addAgent/setTarget/update`；动态障碍 `nav.addObstacle({shape:"box"|"cylinder",...})` / `removeObstacle(id)`（烘焙时挖洞并重烘焙受影响的块，群体自动绕行）。示例 `20-navigation`。
- **动画**：`GLTFLoader` 加载带骨骼的 glTF 得到 `animator`：`play(name, {fade})`、`setLayer`（混合、遮罩覆盖、叠加）、两骨 IK；GPU 蒙皮。示例 `21-animation`，演示 `24-third-person`。
- **界面**（RmlUi，HTML/CSS 风格的 `.rml`）：`new UI(renderer, { scale })`、`loadDefaultFonts()`、`loadFile("ui/hud.rml")`、`element(id).text = ...`、`ui.frame(dt)`；系统字体含中文，4 倍缩放仍然清晰。文本框（`<input>`、`<textarea>`）有焦点时自动打开窗口的文字输入，`ui.wantsTextInput` 告诉游戏别处理字母键；自己的文字输入用 `input.textInput(true)`。示例 `22-ui`、`49-ui-input`。
- **音频**：`new AudioSystem({ physics })`、`follow(camera)`、`createTone` 或加载 wav/mp3/flac/ogg、`play(sound, { position })`、每帧 `update()`；方位、衰减和遮挡自己计算，无声卡也能跑。**混音总线**：`audio.bus("music").volume = 0.5`、`muted`、`play(s, { bus: "voice" })`、`audio.duck({ bus, when, gain })`、`bus.reverb = { wet }`、`audio.reverbZone({ center, radius, wet })`（自写确定性 Freeverb，离线 `audio.render` 可复现）。**资产热重载**：运行中改写贴图、glTF（含 .bin）、声音文件，对象原地更新（`onAssetReload`、`reloadAsset`、示例 `48-asset-reload`）。示例 `23-audio`。
- **存档**：`new SaveGames({ version })`，`write(slot, data)`、`read(slot)`。
- **调试可视化**：`new DebugView(renderer)`，`physics(world, center, radius)`、`nav(navMesh)`、`skeleton(animator, matrix)`、`audio(...)` 画线，最后 `render(camera, ui.texture)`。
- **批量模拟**：游戏在结束时 `sim.report({ ... })` 然后 `sim.finish()`（只在 `nova sim` 下才结束运行，所以可以无条件调用）；所有随机用 `random`（按局设种子）；`sim.active` 为真时跳过画面和声音。
- **确定性**：固定 60 Hz 步长、带种子的随机数、物理和导航的状态哈希；`registerState("名字", () => 状态)` 把游戏状态纳入 `ctl state.hash`；`nova run ... state-log=<文件>` 每帧写一行状态哈希。性能：`nova bench` 报告 `game_ms`（游戏线程每帧耗时），基准场景 `bench/scenes/b5-object-stress`；`InstancedMesh` 只改了一部分实例时，对每个改过的实例调用 `addUpdateRange(i)`，渲染器就只重新读取这些实例。设计与取舍见 `docs/decisions/0009-p6-gameplay.md` 和 `docs/architecture/{physics,nav,anim,audio,ui}.md`。

**高端光栅（P7）**：渲染器默认带全局光照（DDGI 探针，`renderer.gi`）、GTAO（`renderer.ao`）、光追太阳/局部光阴影（`rayTracedShadows`，无光追时回退 CSM + PCSS；`traced = false` 的投射体用补充阴影图（植被另有光追代理，见下文 Q3））、光追反射加层级屏幕空间反射回退（`rayTracedReflections`、`renderer.ssr`）；`nova.json` 的 `render` 里可以覆盖这些开关做实验。局部灯 ≥16 盏时自动分簇（`renderer.lightCulling`，`bench/scenes/b9-clustered-lights`，ADR 0023）；透明/折射物体写运动矢量。`Renderer.debugView` 有 gi、ao、depth、motion、decals、roughness、metalness 等视图。色调映射默认 ACES 2.0 输出变换（ADR 0034，对比数据在 `bench/tonemap/`），`renderer.toneMapping = ACESFilmicToneMapping`（Hill 拟合）、`AgXToneMapping`、`NeutralToneMapping` 或 nova.json `"render": { "toneMapping": "aces" }` 换掉（`docs/architecture/post.md`）。**HDR 输出**：`hdr=on`（scRGB）/ `hdr=pq`（HDR10：R10G10B10A2 + ST.2084 + Rec.2020）或 nova.json `render.hdr`，`renderer.paperWhiteNits`（203）/`peakNits`（1000 或显示器报告）/ nova.json `render.paperWhiteNits`、`peakNits` / ctl `render.paperWhiteNits`；HDR 有自己的肩部曲线（SDR 画面到膝点，之后逼近峰值），UI 白 = 纸白，`hdr=pq` 截图是 16 位 `.pq.png`（cICP），公式与 GPU 验证见 `hdr.test.ts`、`tools/nova_tools/tonemap_suite.py --hdr`；真实 HDR 显示器观感需要外部条件。
- **参考路径追踪器**：`nova run <项目> mode=reference spp=N frames=2 autoshot=2`（必须带 `frames`/`autoshot`，否则不退出）；B2 参考图在 `bench/reference/`，`python tools/make_reference.py` 重新生成。
- **场景功能**：`RectAreaLight`、IES/cookie/光照函数（示例 28）、`Decal`（29）、`MeshPhysicalMaterial.transmission` 折射（30）、`Atmosphere` 物理天空与昼夜（26）、`renderer.fog` 体积雾（27；有光线查询时太阳光柱走全视距的光追可见度、`castShadow` 的局部灯在雾里投影，默认开，`fog.rayTracedSun/localShadows/lightExtinction`，ADR 0027）、`renderer.post` 模块化后处理（25）。设计、偏离与已知限制见 `docs/decisions/0010-p7-render.md`、`docs/architecture/{render,post,atmosphere}.md`。

**虚拟化几何与流送（P8）**：`import { VirtualGeometry, VirtualMesh, WorldPartition } from "nova"`。
- **容器**：`VirtualGeometry.bake(".nova/vg/x.nvg", [{ kind: "rock"|"knot"|"terrain", seed, triangles }])` 烘焙程序化网格（已有同数量的就跳过；路径必须在 `.nova/` 下）或 `VirtualGeometry.open(路径)`；`new VirtualMesh(几何, 网格序号, 材质, 实例数)`，`setMatrixAt(i, 矩阵)`；一个渲染器只能用一个容器。几何按屏幕误差（1 像素）选簇层级，页由 DirectStorage（没有则 CPU）按需流入页池；`renderer.virtualGeometry.settings`（`errorPixels`、`poolMB`、`backend`、`blocking`…）和 `.stats`。
- **世界分区**：`new WorldPartition({ cellSize, loadRadius, load(cell) {…可以是 function*…} })`，加入场景后每帧 `world.update(camera.position)`；每帧只在 `budgetMs`（2 ms）内推进加载，卸载超出 `unloadRadius` 的单元格。
- **显存预算**：`nova.json` 的 `render.vramBudget`（MB，默认 OS 允许的 80%）；超出时先缩小页池，再降分辨率；`renderer.videoMemory` 读数。
- **限制**：虚拟网格在光栅里画完整簇层级；光追模式看到按视角大小选级的代理（见下文「虚拟网格进光追」，`bake` 和 `bakeMeshes` 的容器都有代理）；运动的实例有自己的运动矢量（保留上一次打包的矩阵）。示例 `31-virtual-geometry`；基准 `bench/scenes/{b3-geometry,world-stream,stream-bench,vram-pressure}`；设计与偏离见 `docs/decisions/0011-p8-virtual-geometry.md`、`docs/architecture/vgeo.md`。
- **`nova bench`** 报告 `frame_ms.p50/p99/max`（墙钟帧间隔）。`nova gate <项目> --shots <批次>/shots.json` 串起视觉工作流的简报、分层证据、资产和性能门禁。

**虚拟纹理与烘焙位移（Q9）**：`import { VirtualTextureSet, VirtualGeometry, displaceGeometry, Terrain } from "nova"`。
- **虚拟纹理**：`VirtualTextureSet.bake(".nova/vt/x.nvt", [{ kind: "stone", seed }])`（程序化，每个材质 3 张 4096² 贴图）或 `{ kind: "image", file, usage }`；`set.material(i)` 得 `{ map, normalMap, ormMap }`，像普通纹理那样接到材质上。页（128² + 8 texel 边框）按屏幕反馈（自己的 compute pass）从 BC7（颜色/ORM）/BC5（法线）烘焙文件经 DirectStorage 流进固定页池（`renderer.virtualTextures.settings.poolMB`，默认 192），没到的页退到更粗的 mip，不出黑块。只有材质槽 0–4，不能 alpha 测试。
- **地形**：`new Terrain({ virtualTexture: true })`，整块地形一张 GPU 现算的虚拟纹理（`terrain_vt.slang`）。
- **位移**：`VirtualGeometry.bakeDisplaced(path, [{ geometry, displacement: { height, scale, maxEdge } }])`（高度函数或高度图，自适应细分、无裂缝、平滑法线）；`displaceGeometry` 只做位移。示例 `50-virtual-textures`；基准 `bench/scenes/{q-vt,q-vt-terrain,q-displace}`，`tools/nova_tools/{vt_suite,displace_suite}.py`；架构 `docs/architecture/vtex.md`，决策与数据 `docs/decisions/0032-virtual-textures-displacement.md`。

**混合光追（P9）**：`nova run <项目> mode=hybrid [denoiser=auto|rr|nrd]`，或 nova.json 的 `"render": { "mode": "hybrid", "denoiser": "nrd" }`。需要 DXR 1.1（没有则回退光栅并报 NV-RENDER-0001）。
- **管线**：可见度缓冲 → resolve 把漫反射/镜面信号和引导缓冲写出 → 降噪 → 合成（`漫反射×反照率 + 镜面×F + 自发光`）→ 前向。光追做：太阳和局部灯阴影（`castShadow` 的灯没有数量上限，每像素 4 条射线按贡献抽样，ADR 0028；无光追的光栅没有局部灯阴影）、光泽反射（粗糙度 < 1；多次反射：命中点是镜面/金属时光线继续，镜面套镜面最多 `renderer.reflectionBounces` 段，Q8，ADR 0030）、一次漫反射反弹（`renderer.rayTracedGi`，默认开）、RTAO（`renderer.ao.enabled` 且关闭光追 GI 时）、ReSTIR DI。
- **降噪**：`renderer.denoiser`：`"auto"`（默认：窗口 + DLSS + RTX 时用 **DLSS 光线重建**，否则 **NRD** REBLUR）、`"rr"`、`"nrd"`。无头运行没有 DLSS，只有 NRD 路径。
- **大量小灯**：`new LightCloud(count, { range, radius })`，`set(i, x, y, z, r, g, b)`（颜色已乘以强度）后 `markDirty()`，`scene.add(cloud)`；10 万盏、范围 3 m 能跑 60 fps。**自发光网格**（`emissive` 非零、`emissiveIntensity`）的三角形自动成为 ReSTIR 的光源。设置面 `renderer.restir`（候选数、空间半径、时间历史上限…）。
- **光栅模式可以单开光追功能**：`renderer.rayTracedReflections`（默认开）、`renderer.rayTracedShadows`、`renderer.gi.enabled`、`renderer.ssr.enabled` 各自独立。示例 `33-rt-reflections`。
- **加速结构**：TLAS 实例布局不变时原地更新，蒙皮/形变网格每帧 refit，静态场景稳态零开销；`renderer.accelStats` 读取最近一帧的工作量。
- **诊断**：ctl `eval` 里可以用 `__novaRenderer`（第一个渲染器）；`nova bench` 的 pass 表里有 `restir`、`hybrid`。示例 `32-hybrid`；基准 `bench/scenes/b4-lights`（10 万灯 + 1200 个自发光面板）。
- **限制**：SIGMA 没有集成，NRD 路径的阴影半影比 RR 路径软；间接光的多次反弹来自辐射缓存（见下，Q1），DDGI 只在缓存没有体素时回退；BLAS 不压缩。设计、偏离和测量见 `docs/decisions/0012-p9-hybrid-rt.md`、`docs/architecture/render.md`。

**实时路径追踪（P10）**：`nova run <项目> mode=pt`，或 nova.json 的 `"render": { "mode": "pt" }`；运行中可以随时 `renderer.mode = "raster" | "hybrid" | "pt" | "reference"` 切换（四种模式之间切换不泄漏资源）。
- **是什么**：混合管线（可见度缓冲、ReSTIR DI 处理 `LightCloud` 和自发光网格、降噪）加上多次反弹的路径：每个像素对漫反射瓣和镜面瓣各追踪一条路径（每个路径顶点有太阳/局部灯的下一事件估计和 Russian roulette），代替混合模式的单次反弹。路径代码在 `lib/shaders/nova/ptcore.slang`，**参考路径追踪器（`mode=reference`）调用同一份**：BSDF 采样、吞吐量、直接光完全一致（白炉测试 `bench/scenes/furnace`：两种模式下球都和天空一样亮）。
- **设置**：`renderer.pt.bounces`（默认 3：第一个表面之后的路径顶点数）、`renderer.pt.accumulate`（默认开）、`accumulateAfter`（48 帧）、`spp`（运行选项 `spp=N`：累积够 N 帧才允许退出，要配合 `frames`/`autoshot`）。nova.json：`ptBounces`、`ptAccumulate`、`ptAccumulateAfter`。
- **静止累积**：视图不变（相机、灯、场景、材质都没变）时把带噪的帧加起来，满 `accumulateAfter` 帧后用平均值代替降噪图像，画面收敛到参考渲染器的结果（B2 三个机位 256 帧后 FLIP 0.046/0.047/0.060，对参考）。相机一动就回到降噪图像（`denoiser=auto|rr|nrd`，同混合模式）。
- **虚拟网格进光追**：混合和路径追踪模式下，`VirtualMesh` 通过代理网格进入加速结构（`VirtualMesh.rayProxies(x, y, z)`：三级 2048 / 16384 / 131072 个三角形，每个实例按视角大小选一级，`rayLodTriangles`/`rayLodAngles`；`Mesh.rayOnly = true`：只被光线看到、不光栅化、不进阴影贴图）；只有用 `VirtualGeometry.bake`/`bakeMeshes` 烘焙的容器有代理（`open` 打开的没有）。参考追踪器用完整的源网格（`referenceMesh()`）。**植被进光追（Q3，ADR 0031）**：`Vegetation` 的绘制网格仍是 `traced = false`，另有简化的 `rayOnly` + `rayProxy` 代理装最近的 `rayBudget` 棵（默认 1024）、`rayDistance` 以内的植物，所以植物出现在反射、GI、局部灯阴影和太阳阴影里；`new Vegetation({ traced: false })` 关掉，`plants: [{ species, x, z }]` 手放植物，`prewarm(camera)` 一次摆完，`createSpecies("canopy")` 是 alpha 镂空叶片卡的树；质量度量 `python tools/nova_tools/quality_suite.py --scene foliage`（`bench/scenes/q-foliage`，六个机位 mirror/lamp/bleed/dapple/rock/rock2，参考 `bench/reference/q-foliage-*.png`；参考追踪器追踪 `traced = false` 的网格）。
- **辐射缓存（Q1，ADR 0026）**：`renderer.radianceCache`（默认开，`render.radianceCache`；`enabled`、`cellSize`、`lodDistance`、`capacity`…）：自己实现的 SHaRC 式世界空间哈希缓存（体素 = 位置 + 法线桶，格边随距离变大，每项 40 字节，默认 40 MB，约 0.2 ms），pt 的路径在最大反弹处终止在缓存里而不是截断，混合模式的 GI/反射命中点和远处表面读它（DDGI 只是回退）；薄墙不漏光，封闭炉能量误差 1.2%。度量套件 `bench/scenes/q-gi` + `python tools/nova_tools/quality_suite.py`。 镜面套镜面的度量套件 `bench/scenes/q-mirror`（`quality_suite.py --scene mirror`，Q8，ADR 0030）。
- **焦散（Q11，ADR 0033）**：`renderer.caustics`（`lib/nova/render/caustics.ts`，着色器 `caustic*.slang`）：太阳和点光/聚光经镜子、铬球（`metalness > 0.5` 且 `roughness ≤ 0.15`）、玻璃和水面网格（`transmission > 0.5`）聚到漫反射表面的光，用光子图画（世界空间哈希体素，每帧 131072 个光子，历史 32 帧；`mode=hybrid`、光追光栅、pt、reference 共用，参考用同一张更密的图）；**场景里有投射体才启用，没有则零开销**（无缓冲、无 pass）；`renderer.caustics.enabled`（默认 true；`render.caustics`）、`photons`、`cellSize`、`history`。有投射体的场景 GPU +0.5 到 +2.1 ms @1440p（光子 pass + 读图）。FFT `Ocean` 后效不在光追场景里，没有焦散光子（水用折射网格；水下接收面的直接太阳项由 `Ocean` 按折射太阳自己合成，需要 `PostContext.rayScene()`，`Ocean.caustics = 0` 关闭）；只有太阳和点光/聚光发光子。度量 `quality_suite.py --scene mirror` 的 `caustic-chrome/-mirror/-glass/-pool`（混合 FLIP 0.058/0.069/0.047/0.078，限 0.08）。
- **限制**：二次顶点上只对太阳和局部灯做下一事件估计，发光网格和 `LightCloud` 只在第一个表面由 ReSTIR DI 直接采样（间接光里的发光面靠路径撞上，面板大时噪声大）；ReSTIR GI（`renderer.restirGi`，pt 的第一顶点复用，ADR 0028）默认关：Q-GI pt −24%，但 B2 城市 pt 相机变差 35%，混合里没有收益；没有完整 ReSTIR PT；没有 NRC、Mega Geometry、OMM、SER、光源 BVH（见 ADR 0013）；路径的透射/折射和次表面在 P11 加入（见下）。示例 `34-path-tracing`。设计与偏离见 `docs/decisions/0013-p10-path-tracing.md`、`docs/architecture/render.md`。

**材质与角色（P11）**：`import { OpenPBRMaterial, SkinMaterial, HairMaterial, EyeMaterial, ClothMaterial, MaterialXLoader, mixMaterials, layerMaterials, createHumanoid, CharacterController, humanoidMotionDatabase, FullBodyIK, FaceRig, Hair, createCape, PhysicalAnimation } from "nova"`。
- **材质**：四种渲染模式共用一个 BSDF（基底 + 次表面 + GGX 各向异性 + 薄膜 + 清漆 + 绒面 + 透射；头发另有 Marschner 式模型）。`OpenPBRMaterial` 的参数用 OpenPBR 的名字（`coatWeight`、`fuzzWeight`、`thinFilmWeight`、`subsurfaceWeight`、`transmissionWeight`、`specularRoughnessAnisotropy`…）；视差遮蔽用 `heightMap` + `heightScale`，细节法线用 `detailNormalMap`。`new MaterialXLoader().load("assets/x.mtlx").materials.get("名字")` 导入 MaterialX（子集，节点图里不认识的节点给警告，不生成 Slang）；`mixMaterials(a, b, t)` / `layerMaterials(base, [{ material, coverage }])` 混合与分层。示例 `35-materials`；B8 基准 `bench/scenes/b8-materials`（对 CPU 参考的 FLIP）。
- **皮肤、眼睛、头发（Q4、Q5，ADR 0029）**：`SkinMaterial` 在光栅与混合里走屏幕空间可分离次表面（`renderer.subsurface.enabled`/`scale`，默认开、1；ctl `render.sss`），路径追踪与参考仍是随机游走。`EyeMaterial` 有角膜折射（虹膜视差）、虹膜焦散（所有模式共用 `eyeCausticGain`）和湿润清漆，`createTearMeniscus(options)` 给眼睑加泪液弯月面网格。`HairMaterial` 是 Chiang 等 2016 的 R/TT/TRT 发丝 BSDF（路径追踪和参考共用采样，光栅/混合用解析瓣 + 多重散射近似 `hairMs`）；`Hair({ sweepBack })` 把发丝向后梳。头部这种厘米级场景要把 `renderer.ao.radius` 调到几厘米（默认 1.5 m）。质量度量 `python tools/nova_tools/quality_suite.py --scene skin`（`bench/scenes/q-skin`，四个机位 face/eye/hair/profile，参考 `bench/reference/q-skin-*.png`）。
- **角色追踪预算**。`renderer.hairTracing.budgetMs = 0` 以 `resolve` GPU 5 ms 为目标，正数指定毫秒。默认 `-1` 每帧追踪所有像素；设置 `maxPixelFraction` 可限制每帧更新的块比例。视角变化和遮挡解除时，失效像素立即补采样。按 `quality_suite.py --scene skin --windowed --modes hybrid` 检查 DLSS Quality 和 RR 窗口画质。
- **角色**（`docs/architecture/character.md`）：`createHumanoid()` 给一个程序化人形（骨架 + 蒙皮网格 + 面部变形目标 + 眼球 + 走/跑/停/站片段，不需要任何素材）；**运动匹配控制器**：`const ctl = new CharacterController(hero, humanoidMotionDatabase(hero)); ctl.setInput([vx, vz]); ctl.update(dt);`（世界速度，米/秒；内部搜索、移动根、脚锁定、同步 `hero.root`；`ctl.position`、`ctl.speed`、`ctl.clipName`）。要用自己的片段：`new MotionDatabase(skeleton, [{ clip, loop, speed(t) }])`。`FullBodyIK`（`reach("hand.R", target)`、`look(target)`，`animator.update` 之后 `solve()`）、`FaceRig`（`setExpression`、`say(viseme)`、自动眨眼）、`Hair`（发丝 + 引导线模拟 + LOD，`update(dt, camera)`）、`createCape`（布料披风）、`PhysicalAnimation`（受击弹簧偏移，`hit(joint, dir, strength)`）。示例 `36-character`；基准 `bench/scenes/b6-characters`（5 个英雄 + 50 个群众）。
- **自己写骨骼代码**：`animator.readLocal()` / `writeLocal(data)`（每节点 10 个 float：平移、四元数、缩放）；`animator.play(clip, { restart: true, time })` 重新开始同一个片段；`SkinnedMesh.updateInterval = 2` 让远处角色隔帧蒙皮。
- **站立转身**：两脚着地时身体朝向偏离落脚朝向 > 0.45 rad，最扭的脚抬起重新落脚（`FootLock.stepAngle/stepTime/stepHeight`，控制器选项 `standingTurnRate`），ADR 0021。**限制**：程序化人形是人偶（脸只有变形目标和眼球）；脚锁定的腿 IK 按 `createHumanoid` 的比例写死；物理动画混合是弹簧偏移，不是 Jolt 布娃娃；布料是 CPU 的位置动力学；光栅模式的透射是屏幕空间折射（与参考差距最大）；没有 RTX NTC 和神经材质（可选项，没做）。设计与偏离见 `docs/decisions/0014-p11-materials-characters.md`。

**环境与特效（P12）**：`import { ParticleSystem, VolumetricClouds, Weather, WEATHER_PRESETS, Ocean, Terrain, Vegetation, createSpecies, WindField, GasSimulation, Destructible, voronoiFracture } from "nova"`。除地形/植被/破坏外都是 `renderer.effects.add(...)` 的屏幕空间效果（运行在 HDR 场景上，四种模式一致，不进光追和参考渲染器）。
- **天气与昼夜**：`const weather = new Weather(renderer, { atmosphere, sun, timeOfDay: 9, dayDuration: 240 }); weather.setWeather("clear"); weather.transitionTo("rain", 12); onFrame(() => weather.update(time.delta, camera))`。预设 clear/partly/overcast/rain/storm/snow/fog；它驱动大气、云、雾、雨雪粒子、地面湿润与积雪（`renderer.surfaceWeather`，在光栅/混合/光追命中处的表面上生效）和曝光。示例 `38-weather`。
- **粒子**：`renderer.effects.add(new ParticleSystem({ capacity, rate, shape, position, direction, speed, lifetime, colorStart, colorEnd, gravity, turbulence, wind, collision: { ground, depth, spheres }, streak, lit, shaders: { emit, update, render }, user }))`。发射/更新/渲染是三个 Slang 阶段（`lib/shaders/nova/particle_*.slang`，参数块在 `particledata.slang`），`shaders` 选项用项目 `shaders/` 里的文件替换任意一个；`readback()` 回读池。百万粒子约 1 ms GPU。示例 `37-particles`（含三个自定义阶段）。粒子和拖尾把自己的运动写进运动矢量（DLSS/TAA 不拖影）；`mesh: "cube"|"icosphere"|"shard"|BufferGeometry` 让粒子变成实心小网格（逐粒子颜色、自转、受光）；`renderer.effects.add(new RibbonTrails({ lifetime, width, colorStart, colorEnd, blend }))` 加 `trails.create()` 得到一条带（`setPosition(x,y,z)` 每帧调用，或 `target` + `offset` 跟随物体）：剑光、弹道、速度线。示例 `47-trails`，设计见 `docs/decisions/0021-motion-vectors-trails-mesh-particles.md`。
- **海洋 / 地形 / 植被 / 云**：`renderer.effects.add(new Ocean())`；`const terrain = new Terrain({ size: 4096, seed: 3 }); scene.add(terrain); const vegetation = new Vegetation({ terrain }); scene.add(vegetation);` 每帧 `terrain.update(camera); vegetation.update(camera, time.elapsed);`；`renderer.effects.add(new VolumetricClouds())`（用了 `Weather` 就不必；光照有多重散射倍频、天空/地面光和光晕，`scatter*`/`sky*`/`groundAlbedo` 设置，`reference = true` 是蒙特卡洛真值，ADR 0027）。`terrain.heightAt(x, z)` 取地面高度。示例 `39-ocean`、`40-terrain`，基准 `bench/scenes/b7-world`。
- **烟火与破坏**：`new GasSimulation({ position, size, resolution })` + `addEmitter` / `explode`（`renderer.effects.add`）；`new Destructible(...)`（盒体 Voronoi 碎块 + Jolt）。示例 `41-volumes`、`42-destruction`。
- **性能要点**：大量会变化的实例用 `mesh.traced = false` 留出光追结构（`Vegetation` 的绘制网格如此，光线经它的有预算的简化代理看到植物），否则每次实例数变化都整个重建 TLAS；地形着色有每帧时间预算。设计与偏离（无 NanoVDB、无 impostor/OMM、无网格粒子/粒子光源、地形不是 GPU RVT）见 `docs/decisions/0015-p12-environment-fx.md`、`docs/architecture/environment.md`。

**打包与画质（P14）**：`nova package <项目> --verify` 做出 `.nova/package/<name>/`（可发给别人的文件夹；包里没有 `.ts`/`.slang`/`.pdb`，没有编译器）。打包版本 `data/game.pak` 存在即进入打包模式：写入只能到用户数据目录，着色器从档案预编译、后台预热。`nova.json` 的 `package` 段（版本、公司、图标、`record` 参数组）。`import { applyQuality, detectQuality, qualityPresets } from "nova"`：`applyQuality(renderer, "auto", scene)`，四档 low/medium/high/ultra，`preset=` 命令行或 `render.preset` 覆盖。nova.json 的 `"render": { "mode": "auto" }`（`nova new` 的三维模板就是这样）让 `applyQuality` 同时选渲染模式：`high`/`ultra` 且有 DXR 1.1 用混合光追，否则光栅；显式 `mode=` 总是优先。`crash-test=<kind>` 选项故意崩溃。完整说明、与计划的偏离（zlib 档案、无加密、可选模块未交付）见 `docs/architecture/package.md` 和 `docs/decisions/0017-p14-packaging.md`；示例 `46-quality`。

**程序化与 AI 素材管线（P13）**：`import { noise, sdf, sdfToGeometry, extrude, lathe, lsystem, lsystemGeometry, mergeGeometries, scatter, poissonDisk, bakeTexture, patterns, Synth, synthPresets, roomImpulse, rt60, convolve, compareNoise, ProceduralGait, Spring } from "nova"`。完整说明 `docs/architecture/procgen.md`。
- **只用代码做内容**：噪声 CPU 和 GPU 结果一致（`import nova.noise;`，`compareNoise` 自检）；SDF 建模再 `sdfToGeometry` 提取网格；`extrude`/`lathe`/`lsystemGeometry` 造网格；`scatter({ area, spacing, seed, height, rules, exclude })` 按规则放置；`bakeTexture` + `patterns` 烘焙程序化贴图。示例 `43-village`（整个村庄只靠代码）、`44-procgen`（工具箱）。大量实例用 `InstancedMesh`（树、岩石）。
- **程序化音频**：`Synth` 节点图 `render(节点, 秒)` 出采样，`AudioSystem.createSound` 播放；`roomImpulse(physics, 声源, 听者)` 是光线追踪的房间脉冲响应（离线），`convolve` 加混响，`rt60` 求混响时间。示例 `45-procedural-audio`。物理世界是单例，多个房间要依次建、`dispose()`。
- **素材生成与验证**：`nova asset gen <mock|comfyui|image3d|路径> <request.json> [--project 目录]` 走插件协议（stdin 请求 JSON → 生成器写文件 → stdout 最后一行 JSON 清单 → 导入 `assets/generated/<id>/` + 验证）；`nova asset validate <文件|目录>` 只验证（glTF/PNG/WAV 的规则清单见 procgen.md）。验证有错误时退出码 2。
- **偏离**：没有 Steam Audio（自己的光线追踪声学，离线）；SDF 提取在 CPU；ComfyUI 和图生 3D 适配器需要外部服务，不在自动验收里。见 `docs/decisions/0016-p13-procedural-assets.md`。

**glTF 材质扩展贴图**：清漆/清漆粗糙度、光泽色/粗糙度、透射、镜面强度、虹彩的贴图打包成 `clearcoatMap`、`sheenMap`、`layerMap` 并渲染；`KHR_materials_dispersion` 导入为 `dispersion`（暂不渲染）；`KHR_texture_transform` 任意角度旋转都渲染（`Texture.rotation`）。

**纹理压缩**：glTF 和 `TextureLoader` 加载的贴图默认烘焙成块压缩（颜色/数据 BC7，只被法线槽用的法线图 BC5，z 在着色器里重建），不小于 256×256 且边长是 4 的倍数才压；`new GLTFLoader().compress = false`、`TextureLoader.compress = false`、nova.json `"assets": { "compressTextures": false }` 或 `nova cook <项目> compress=0` 关闭；自己做的 `DataTexture` 用 `compressTexture(tex)`。自研编码器在 `engine/asset/src/bcn.cpp`，策略和测量见 `docs/architecture/asset.md`、`docs/decisions/0024-block-compressed-textures.md`。

**输入与平台**（`lib/nova/input.ts`、`lib/nova/app.ts`，见 `docs/architecture/input.md`）：
- **手柄**：`input.gamepad(i)`（`isDown/wasPressed/wasReleased("a")`、`axis("leftx")`，摇杆带死区，扳机 0..1；`connected` 在收到第一个事件后为真）。
- **动作映射**：`input.actions.bind("jump", ["Space", "pad:a", "mouse:1"])`、`bindAxis("move.x", { negative: ["A"], positive: ["D"], pad: "leftx" })`，再读 `down/pressed/axis`；游戏读动作名，与设备无关。
- **鼠标**：`input.lockMouse(true)` 捕获鼠标（隐藏光标、不出窗口，`input.mouse.dx/dy` 照常给相对移动），`input.showCursor(bool)` 只显示或隐藏。无窗口运行时忽略。
- **退出**：`quit()`（`import { quit } from "nova"`）在当前帧结束后以退出码 0 结束进程，用于“退出”菜单项。
- 手柄和鼠标事件和键盘一样可录进回放（`gamepad_button`、`gamepad_axis`）、由 `ctl input.send` 注入。
- **打包版本接受 `input=`**：游戏发行文件夹里的 exe 的每个参数都是 `key=value` 选项，所以 `game.exe input=replays/x.json seed=1` 从 `game.pak` 里读回放并重放（打包时 `replays/` 一并进档案）。

**测试原则**：只写能抓住真实故障的最少测试，开发中只验证改动的那条路径，完整的 `nova accept` 只在阶段末跑一次。

构建环境：自动查找 MSVC（PATH、`NOVA_MSVC_SETUP`、`~/tools/msvc/msvc/setup_x64.bat`、vswhere）；CMake 和 Ninja 需要在 PATH 上。**不要设置 `_CL_=/WX-`。**

模块分层规则在 `engine/modules.json`，一个模块只能依赖层级更低的模块，`nova lint` 强制检查。

## 已知坑

见 PLAN 附录 A，以及本仓库开发中新发现的 [docs/architecture/pitfalls.md](docs/architecture/pitfalls.md)（新坑追加到那里）。

**1.0 总验收与旗舰演示（P15）**：三个演示在 `demos/`，每个都有 README、测试、黄金图、回放，可 `nova package --verify`：`open-world`（B7 的环境演示：昼夜、天气、水体、植被，按 1/2/3 切换光栅、混合、路径追踪）、`hero-combat`（第三人称战斗：英雄级角色、运动匹配、特效、可破坏物、空间音频；`view=autoplay` 由机器人打斗）、`ai-game`（《拾光者》，一个没有先前上下文的 AI 会话从零写成的小游戏）。P15 的验收套件 `tools/nova_tools/accept_p15.py` 重新运行 §11.2/§11.3/§11.4 的每一项指标；公共 API 文档规则见 `tools/nova_tools/api_coverage.py`（每个导出有 JSDoc，每个函数/类/常量有示例）；所有模块都有 `docs/architecture/<模块>.md`（`graph`、`scene`、`test` 是保留的接缝，文档说明功能在哪里）。与计划的偏离见 `docs/decisions/0018-p15-release.md`；报告 `docs/acceptance/P15.md`、`P15-demos.md`、`P15-audit.md`。
