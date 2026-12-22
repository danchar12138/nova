# 玩法配方：输入、物理、导航、动画、音频、界面、存档、确定性

## 目标

八个短配方，每个都有来自仓库的真实代码和一个确认办法。项目按需组合接口，使用 `nova new <目录>` 建立空入口（见 [new-project-and-iterate.md](new-project-and-iterate.md)）。

## 前置

- 项目是 `nova new` 生成的（带 `AGENTS.md`、`tests/`、`replays/`）。**规则写进不依赖渲染的 `src/game.ts`**，`main.ts` 只显示和接输入，这样测试、回放、`nova sim` 都直接跑规则。
- 查 API：`lib/nova/<模块>.ts` 的 JSDoc 和 `docs/api/index.md`。不要凭记忆写，没把握就去读源码。

## 步骤

### 1. 输入动作与手柄（`lib/nova/input.ts`、`docs/architecture/input.md`；示例见 `tests/projects/lib-tests/tests/input.test.ts`）
```ts
input.actions.bind("jump", ["Space", "pad:a", "mouse:1"]);
input.actions.bindAxis("move.x", { negative: ["A", "Left"], positive: ["D", "Right"], pad: "leftx" });
if (input.actions.pressed("jump")) { /* 按下那一帧 */ }   // down(名)=按住，axis(名)=-1..1
const pad = input.gamepad(0); pad.isDown("a"); pad.axis("leftx");   // 摇杆死区 0.15
input.lockMouse(true);   // input.mouse.dx/dy 给相对移动；退出菜单用 quit()
```
确认：手柄事件（`gamepad_button`/`gamepad_axis`）能由 `ctl input.send` 注入、写进回放，动作对所有来源同样有效（`input.send` 的命令行参数写法未验证）。

### 2. 物理：刚体、角色、射线（`examples/19-physics`、`tests/fixtures/templates/third-person/src/game.ts`、`tests/fixtures/templates/fps/src/game.ts`）
```ts
const physics = new Physics({ autoStep: false });                       // 自己在 onFixedUpdate 里 step
physics.addBody({ shape: "box", motion: "static", halfExtents: [20, 0.5, 20], position: [0, -0.5, 0] });
const ball = physics.addBody({ shape: "sphere", radius: 0.5, position: [0, 6, 0], restitution: 0.7 });
const hero = physics.addCharacter({ position: [0, 0.05, 0], radius: 0.35, height: 1.7, layer: 1 });
onFixedUpdate((dt) => { hero.move({ velocity: [vx, 0, vz], jumpSpeed: 6, airControl: 0.4 }, dt); physics.step(dt); });
const hit = physics.raycast(eye, dir, 100, { layerMask: 0xffff & ~(1 << 1) });   // 排除角色所在图层
if (hit?.body) hit.body.applyImpulse([dir[0] * 40, dir[1] * 40 + 10, dir[2] * 40], hit.point);
```
要点：角色是世界里的刚体，射线会打到它，射击/视线/音频遮挡必须用 `layerMask` 排除（坑 32）；代价随"醒着的刚体数"增长（坑 33）。确认：`ctl eval code="game.position"` 或 `nova test`；`DebugView.physics(...)` 看线框。

### 3. 导航网格与群体，含击退（`examples/20-navigation`、`tests/fixtures/templates/third-person/src/game.ts`、`lib/nova/nav.ts`）
```ts
const nav = NavMesh.build(levelTriangles(), { agentRadius: 0.4, agentHeight: 1.7, cellSize: 0.25 });
const crowd = new Crowd(nav, { maxAgents: 64 });
const id = crowd.addAgent({ position: p, maxSpeed: 2.4, radius: 0.4 });
const target = nav.nearest(player.position, [4, 8, 4]);   // 玩家可能不在网格上，先吸附到最近点（坑 38）
if (target) crowd.setTarget(id, target);
crowd.setVelocity(id, [dir.x * 6, 0, dir.z * 6]);          // 击退/冲刺：每步调用并逐步减小；直到下一次 setTarget/stop
crowd.update(dt);  const pos = crowd.agent(id).position;
```
`nav.rebuild(几何, min, max)` 只重烘焙改动的块（门开关，见示例 20）。`setVelocity` 的用法来自 `lib/nova/nav.ts` 的 JSDoc，仓库里没有使用它的示例项目。确认：`DebugView.nav(nav)`；`nova test` 里 `nav.findPath(...).found`。

### 4. 动画、IK、运动匹配角色（`examples/21-animation`、`examples/36-character`、`tests/fixtures/templates/third-person/src/main.ts`）
```ts
const gltf = await new GLTFLoader().loadAsync("assets/character.glb");  const animator = gltf.animator!;
animator.play(speed > 0.5 ? "walk" : "idle", { fade: 0.15 });                       // 同名片段重复 play 无效果（坑 65）
animator.setLayer("attack", "wave", { mode: "override", maskRoot: "upperArm", fade: 0.05, time: t });   // 只覆盖上臂以下
animator.setIk("reach", { root: "upperArm", mid: "foreArm", end: "hand", target: [0.5, 1.3, 0.2], pole: [0.5, 1.6, -1], weight: 0.8 });
animator.update(time.delta);
// 不需要素材的人形：const hero = createHumanoid(); const ctl = new CharacterController(hero, humanoidMotionDatabase(hero));
// ctl.setInput([vx, vz]); ctl.update(dt);   // 世界速度 m/s（示例 36）
```
确认：`DebugView.skeleton(animator, 矩阵)` 画骨架；`nova ctl screenshot`；`examples/21-animation/tests/animation.test.ts` 无窗口检查姿态。

**导入骨架跟随旋转手柄**：以下替换上面的固定目标与 `update`。先更新场景物体，再把手柄的局部握点转到动画模型空间。这里 `root` 是示例 21 的 `gltf.scene`，手关节正好在接触中心。

```ts
const goal = root.worldToLocal(handle.localToWorld(new Vector3(0, 0.06, 0)));
animator.setIk("reach", released ? null : { root: "upperArm", mid: "foreArm", end: "hand",
    target: [goal.x, goal.y, goal.z], pole: [0.5, 1, -1] });
animator.update(time.delta);
const handWorld = animator.socketPosition("hand", root.matrixWorld);
```

`pole` 是模型空间中的点，应明确肘部弯向，不要依赖共线时的备用方向。不同模型要核对骨链、坐标系、实际握点偏移与权重；这里只约束末端位置。`nova test examples/21-animation --filter "IK anchor"` 对照运动轨迹、GPU 蒙皮和可见端面，不能凭关节坐标推断表面可见。

**手脚跟随场景物体**：让真正运动的节点提供目标，不用第二个时钟。以 `createHumanoid()` 的 `hero` 和场景中的 `rail` 为例：

```ts
const ik = new FullBodyIK(hero);
ik.contact("hand.L", rail, {
    point: new Vector3(0.235, 0.02, 0),       // 横杆局部坐标，米
    socket: new Vector3(0.055, -0.022, 0.005), // 手关节局部坐标，米
    rotation: new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -Math.PI / 2),
});
// 每帧先移动角色和横杆，再做动画、IK、附件更新、渲染。
hero.animator.update(dt);
ik.solve();
hero.update();
const gap = ik.contactError("hand.L"); // 此时实际骨骼挂点到目标的世界距离，米
// 放开时 ik.contact("hand.L", null)，gap 查询返回 null；恢复时重新绑定。
```

偏移和旋转按值复制，节点每次求解重新读取。`rotation` 是关节相对目标的方向，要求相对角色的坐标轴正交且不镜像；省略时保留动画方向。角色根必须可逆。`weight` 在 0–1，0 释放；`reach` 和 `contact` 对同一肢体互相覆盖。超出骨长不保证到达，若后续有物理或姿态修改，应在修改后再量距离。这里限定内置 Humanoid 的骨链；任意 glTF 先确认关节名、骨长和局部轴，再用上面的 `Animator.setIk` 与 `socketPosition`。不模拟手指、握力或碰撞。

示例 36 按 G 切近景、按住空格放开左手、松开恢复。`nova record examples/36-character frames=90 fps=60 input=replays/grip.json` 看连续画面；`nova test examples/36-character` 对比有符号轨迹与反向反例；`nova test tests/projects/p7-render --filter "posed character"` 读回实际蒙皮顶点。骨骼断言不代替观察皮肤和动作。

### 5. 空间音频（`examples/23-audio/src/scene.ts`、`tests/fixtures/templates/third-person/src/main.ts`）
```ts
const audio = new AudioSystem({ physics });          // 传入物理世界后，被墙挡住的声音衰减
audio.follow(camera);                                 // 监听者跟相机
const hit = audio.createTone(180, 0.1);               // 或 audio.load("sounds/hit.ogg")
audio.play(hit, { position: [x, y, z], volume: 0.5 });   // 循环：{ loop: true, minDistance: 2, maxDistance: 30 }
onFrame(() => audio.update());
```
无声卡也能跑。确认：`audio.logSources()` 每行 JSON 有 `bearing`、`attenuation`、`occlusion`、`gain`，对照几何；`DebugView.audio(audio)` 绿=无遮挡、红=被挡。

### 6. RmlUi 界面与 HUD（`examples/22-ui`、`tests/fixtures/templates/*/ui/hud.rml`）
```ts
const ui = new UI(renderer, { scale: renderer.height / 720 });   // scale = 每 dp 的像素数
ui.loadDefaultFonts();                                           // 系统微软雅黑，中文可用
const hud = ui.loadFile("ui/hud.rml");
hud.element("score").text = game.score;  hud.element("hpfill").style("width", `${hp}%`);
hud.on("click", "start", () => { /* 按钮 id */ });
onFrame(() => { ui.frame(time.delta); renderer.render(scene, camera); });
```
`.rml` 是 HTML/CSS 风格，尺寸用 `dp`。真实窗口的文字输入没有接到界面。确认：`ctl screenshot` 看 HUD；`ui.hovering` 判断鼠标是否在界面上。

### 7. 存档（`lib/nova/save.ts`、`tests/fixtures/templates/third-person/src/main.ts`）
```ts
const saves = new SaveGames({ version: 1 });           // 升级存档格式：{ version: 2, migrations: { 1: (d) => ({ ...d, extra: 0 }) } }
saves.write("quick", game.toSave());                   // 槽名只许字母数字 _ - .，带校验和
const s = saves.read<ReturnType<Game["toSave"]>>("quick");  if (s) game.load(s);   // 不存在返回 null；损坏/过新抛 NV-SAVE-0001
```
开发时往 `saves/` 写 `.json` 会触发热重载（坑 91）：用 `directory: ".nova/saves"` 或加 `hot=0`；打包版自动映射到用户数据目录。确认：写后 `saves.has("quick")`，读回与 `toSave()` 相等。

### 8. 确定性、`registerState`、回放与 `nova sim`（`tests/fixtures/templates/third-person`、`tests/fixtures/templates/sim`）
```ts
registerState("game", () => game.snapshot());          // 纳入 ctl state.hash；再登记 physics.stateHash()、crowd.stateHash()
if (game.state !== "playing") { sim.report({ state: game.state, score: game.score }); sim.finish(); }   // 只在 nova sim 下结束
```
规则里所有随机用 `random`（带种子），步进放 `onFixedUpdate`（60 Hz），不要用 `Math.random`/墙钟。回放 `replays/x.json` 的 `checks` 表达式返回布尔值（坑 37）。命令：
```
nova run P headless=1 input=replays/walk-jump-attack.json    # 回放 + 断言，失败退出码 2
nova run P headless=1 seed=1 frames=300                      # 摘要里 state_hash 两次相同 = 确定
nova sim P --runs=100 --speed=max                            # 末行 JSON 是 sim.report 各项指标的均值/百分位
```
确认（实测）：third-person 模板回放 5 条断言 0 失败；sim 模板 `nova sim --runs=4` 的 `distinct_final_states` 为 4（种子 1..4 各不同）；游戏要有"重开一局"（模板的 `restart()`）否则长回放提前结束。

## 怎么确认成功

- `nova check <项目>` 通过，`nova test <项目>` 全绿（模板自带规则测试）。
- 回放摘要 `"result":"ok"` 且 `replay.failed` 为 0；同参数两次 `state_hash` 一致。
- `nova ctl screenshot` 的画面里能看到该系统的效果（HUD、角色、调试线框）。

## 失败时看哪里

| 症状 | 原因 | 处理 |
|---|---|---|
| 射击总打中自己 | 射线没排除角色图层 | `layerMask: 0xffff & ~(1 << PLAYER_LAYER)`（坑 32） |
| 物理越跑越慢 | 大量刚体醒着；或没 `seed=1` 的时间步长螺旋 | 让大部分睡着；测量带 `seed=1`（坑 33、34） |
| `setTarget` 抛异常 | 目标离网格 > 2 m | 先 `nav.nearest()`（坑 38） |
| 敌人穿过动态刚体 | 群体只受导航网格约束，不推开刚体 | 自己处理接触，或用 `setVelocity` |
| 角色/动画不切换 | 同片段重复 `play` 无效；缺 `animator.update` | 见坑 65；每帧 `update(dt)` |
| 脚滑/IK 错位 | 顺序不对 | 动画 → 脚锁定 → 全身 IK → 物理混合（坑 70） |
| 回放断言失败/不一致 | 用了 `Math.random`/墙钟，或状态没登记 | 换 `random`；`state-log=<文件>` 找第一个分叉帧 |
| HUD 空白/乱码 | 没 `loadDefaultFonts()` 或 `ui.frame` 未调用，id 写错 | 检查 `.rml` 的 id 与 `hud.element(id)` |
| 保存一次脚本就重载 | 项目内 `.json` 被热重载监视 | 写 `.nova/saves`（坑 91） |
| `nova sim` 的 `metrics` 为空 | 没到 `sim.finish()` 就到了 `--frames` | 加大 `--frames` 或 nova.json 的 `sim.frames` |

## 相关文档

- [docs/architecture/](../architecture/)：[input.md](../architecture/input.md)、[physics.md](../architecture/physics.md)、[nav.md](../architecture/nav.md)、[anim.md](../architecture/anim.md)、[character.md](../architecture/character.md)、[audio.md](../architecture/audio.md)、[ui.md](../architecture/ui.md)、[ctl.md](../architecture/ctl.md)（确定性）、[test.md](../architecture/test.md)
- [docs/decisions/0009-p6-gameplay.md](../decisions/0009-p6-gameplay.md)（自研动画/音频空间化、取舍与限制）、[0019-post-1.0-fixes.md](../decisions/0019-post-1.0-fixes.md)（`Crowd.setVelocity`）
- 完整例子：`examples/24-third-person`、`demos/hero-combat`
- 第三方：[jolt](../third-party/jolt.md)、[recast-detour](../third-party/recast-detour.md)、[rmlui-freetype](../third-party/rmlui-freetype.md)、[audio-libs](../third-party/audio-libs.md)、[sdl3](../third-party/sdl3.md)
