# 拾光者 Lumen Scavenger

一个完全由代码生成内容的 3D 俯视角生存射击小游戏，用 nova 引擎做成。项目里没有任何外部素材文件：地形、遗迹、树石、角色、特效、贴图、音效和音乐都是运行时用代码生成的。

## 玩法

暮色降临，黑暗生物涌向一座孤岛。你是提灯的拾光者，要在 **10 分钟**天黑之前：

1. 找到岛上散落的 **10 枚光之碎片**（屏幕右下角的罗盘箭头指向最近的一枚）；
2. 站在碎片旁边保持几秒，把它**唤醒并取走**（唤醒期间会引来一波围攻，可以绕着碎片走位）；
3. 十枚集齐后，**撤离传送门**打开：站进门前的光圈里坚持 8 秒，充能满了就胜利。

失败条件：生命值归零（被击杀），或 10 分钟用完天黑了。

**难度逐渐上升**：威胁值随时间、已取得的碎片数、门打开后和充能期间不断增加，敌人刷新更快、数量上限更高、一次出现的组更大。

| 敌人 | 特点 | 分数 |
|---|---|---|
| 游魂 Wisp | 速度快，贴身自爆 | 10 |
| 巨像 Brute | 血厚、接触伤害高 | 120 |
| 喷吐者 Spitter | 远程，会预判你的走位 | 40 |

**计分**：击杀得分乘以连击倍率（每 5 连击加 0.5，最高 x5.0，连击会随时间中断）；每枚碎片 1000 分；胜利时再加 `3000 + 剩余秒数 x 5 + 剩余生命 x 10`。每枚碎片还会永久强化你（射速、伤害、新星冷却），并回复 15 点生命、重置新星冷却。地上会掉落回血心和狂热能量（短时间内射速翻倍）。

## 操作

| 按键 | 作用 |
|---|---|
| W A S D | 移动（相对镜头方向） |
| 鼠标 | 瞄准 |
| 鼠标左键 | 射击（按住连发） |
| Shift | 冲刺（短暂无敌，冷却 1.4 秒） |
| 空格 / 鼠标右键 | 新星冲击（清理周围敌人，有冷却） |
| Q / E | 转动镜头 |
| Esc | 暂停 / 继续 |
| 标题页：← → / R | 调整 / 随机关卡种子 |
| 标题页：Enter | 开始 |
| 暂停页：R / T | 重新开始 / 回标题 |
| 结果页：Enter（R） / N / T | 再来一局 / 换一座岛 / 回标题 |

界面上也有对应的按钮，鼠标可以点。游戏本身没有做手柄支持（写这个演示时引擎还没有手柄接口；现在有了：`input.gamepad(i)` 和 `input.actions`，见下面“引擎问题”）。

## 运行、测试、打包

在引擎仓库根目录执行（用 `python tools\nova.py`，等价于 `nova.cmd`）：

```
python tools\nova.py run demos\ai-game                      # 玩游戏（窗口模式）
python tools\nova.py run demos\ai-game seed=1                # 确定性模式：固定 60 Hz 步长，随机数带种子
python tools\nova.py run demos\ai-game validation=on frames=300   # 带调试层跑 300 帧，应有 0 个验证错误
python tools\nova.py check demos\ai-game                     # 类型检查
python tools\nova.py test demos\ai-game                      # 11 个测试
python tools\nova.py test demos\ai-game --golden             # 加上黄金图对比
python tools\nova.py test demos\ai-game --golden --update-golden   # 重新生成 golden\default.png（要人工看图）
python tools\nova.py sim demos\ai-game --runs=20             # 无画面批量模拟：自动驾驶机器人玩 20 局，统计胜率
python tools\nova.py bench demos\ai-game runs=1 frames=900 res=2560x1440 view=golden
python tools\nova.py package demos\ai-game --verify          # 打包并在干净环境里自检
```

输入回放在 `replays/`（`play.json` 开始并射击、`flow.json` 暂停/继续/回标题、`golden.json`，都带断言），用 `nova run demos\ai-game input=replays\flow.json headless=1 seed=1` 运行。

两个脚本演示参数：`view=golden`（黄金图用，自己开局、传送到碎片旁、开火）和 `view=tour`（打包记录用，在第 450 帧直接跳到撤离门，走完胜利和结果界面）。需要它们是因为打包后的游戏读不到磁盘上的回放文件（见“引擎问题”）。

### 测试内容（`tests/game.test.ts`，全部确定性）

- 关卡生成：同种子同关卡、不同种子不同；所有碎片、起点、撤离门都能走到，不在障碍物里。
- 移动与交互：移动、被障碍物挡住、冲刺；站在碎片旁边会唤醒，走开会衰减，取走后得分、回血、新星复位，同一枚不能取两次。
- 战斗与计分：射击击杀得分；新星清场后进入冷却再恢复。
- 胜负：被巨像围攻会失败；时间用完天黑失败；自动驾驶机器人关掉刷怪后能胜利；撤离门只有站在里面才充能。
- 确定性：同一种子加同样输入，机器人玩 40 秒两次，状态摘要完全一致；换种子则不同。

### 画质与性能

默认使用 `medium` 画质预设（显卡检测到入门级才用 `low`），命令行 `preset=` 或 nova.json 的 `render.preset` 可以覆盖。原因：引擎的 `auto` 在这台机器（RTX 5070 Ti 笔记本）上选 `ultra`，1440p 下 GPU 约 18 ms，达不到 60 fps；`medium` 加动态分辨率（预算 16.7 ms）在 2560x1440 下 GPU p50 约 9–11 ms。

## 设计说明

### 规则和画面分开

`src/game.ts`、`src/world.ts`、`src/bot.ts` 是纯逻辑，不依赖渲染，使用自己的带种子随机数和固定 1/60 秒步长，所以：

- **同一个种子、同样的输入，结果逐帧一致**（测试直接跑这三个文件；`registerState("game")` 也把状态接进引擎的状态哈希）；
- 机器人（BFS 流场找路、瞄准、冲刺、新星、碎片旁绕圈）能在 `nova sim` 下无画面地打完整局，用来调平衡：技能 0.6 的机器人大约每局都能赢，满技能因为更贪而略低，局时约 4 分钟，留给人类玩家宽松余量。

画面部分 `src/stage.ts`（角色、敌人、子弹、碎片、传送门）、`src/props.ts`（地形和场景道具）、`src/fx.ts`（粒子、冲击环）只读取游戏状态。`src/main.ts` 把输入、镜头、天空、声音、HUD 接起来。

### 程序化内容

- **关卡**（`world.ts`）：种子 → fbm 噪声丘陵 + 边缘山壁；起点和撤离门在相对两侧，碎片用泊松圆盘采样，每个碎片周围是缺了两个口的断柱环、残墙和基座；树和石头用泊松采样撒布，并避开遗迹。
- **地形和贴图**（`props.ts`）：184x184 分段的网格，1024x1024 的反照率贴图用 `bakeTexture` 烘出（草、泥、岩、遗迹石板地面）。柱子用 `lathe`，残墙用 `extrude`，岩石和树冠用 SDF 建模再 `sdfToGeometry` 提取，草丛、发光蘑菇用 `InstancedMesh`。
- **角色**：英雄是引擎的程序化人形（`createHumanoid` + 运动匹配控制器 + 披风），敌人和子弹是实例化的简单几何。
- **声音**（`audio.ts`）：21 个音效由 `Synth` 节点图合成；音乐是两段 21 秒的循环（平静的 pad 与铃音、战斗的低音加鼓点加琶音，A 小调 Am-F-C-G，90 bpm），用加法合成渲染，随战斗强度淡入淡出。
- **视觉**：大气散射天空（随进度从黄昏滑向夜晚）、方向光阴影、体积雾、泛光、色彩分级、暗角、胶片颗粒、GPU 粒子（火花、余烬、萤火虫）、点光源（提灯、碎片、传送门）。

### 界面

`ui/game.rml` 一个 RmlUi 文档，包含 HUD（分数/倍率/连击、倒计时、碎片进度、目标提示、生命与冲刺/新星冷却、罗盘、撤离进度、受击红边、准星）和标题、暂停、结果、加载界面；中英双语，操作提示一直显示在底部。最高分用 `SaveGames` 存在 `.nova/saves`（打包后在用户数据目录）。

## 制作过程（如实记录）

这个游戏是由 AI 从零写出来的，只依赖仓库里的文档和示例，没有联网，也没有任何美术素材。过程大致是：

1. **先读文档，再写代码。** 主要读了 `AGENTS.md`、`docs/architecture/` 里的 render、procgen、ui、audio、character、package、test 等文档，以及示例 `24-third-person`、`43-village`、`44-procgen`、`45-procedural-audio`、`37-particles`、`46-quality`。很多 API 的细节（例如 `patterns.stone` 的选项是 `light`/`dark` 而不是 `color`，`ParticleSystem.burst` 一帧只能触发一次，音频源的 `volume` 是 setter）是读源码 `lib/nova/**/*.ts` 查到的，文档里没写全。
2. **先做规则和机器人，再做画面。** 规则和关卡先写成纯逻辑，写测试、让机器人跑通整局调平衡，然后才接渲染。这样画面出问题时不会怀疑规则。
3. **用引擎内部截图迭代画面。** `nova run ... headless=1 autoshot=N` 取一帧，看图再改。靠这个才发现：地形贴图的 v 方向反了、提灯和碎片的光太亮、传送门过曝、撤离门的横梁会挡住玩家。
4. **走过的弯路**：机器人一开始径直撞进柱子，后来改成 BFS 流场；一局只有 50 秒，加了碎片唤醒时间；早期难度太高，机器人 100 秒内就死，调了威胁曲线和回血；在 1440p 下 `auto` 画质太重，改默认 `medium`；`ui.hovering` 在全屏 HUD 上永远为真，导致鼠标开火无效（逻辑测试测不到，是回放里 `game.shots` 为 0 才发现的），最后去掉了这个判断。

### 引擎问题（绕过方式）

以下三项写这个演示时引擎都还没有，之后已补上，演示没有改动（回放和黄金图绑在现有的输入上）：
- 手柄和输入动作：现在有 `input.gamepad(i)` 和 `input.actions.bind/bindAxis/down/pressed/axis`；演示没做手柄支持。
- 隐藏和锁定鼠标：现在有 `input.showCursor(bool)` 和 `input.lockMouse(bool)`；演示仍用 HUD 里自绘的准星，系统指针仍然可见。
- 退出游戏：现在有 `quit()`；演示仍然没有“退出”按钮，关窗口退出。
- `BufferGeometry` 没有 `rotateX/Y`、`applyMatrix`：自己写了 `src/geo.ts`。
- 渲染器不使用顶点色：地形颜色改用烘焙的贴图。
- `nova test` 的失败信息被截断，看不全；调平衡时改成把结果写文件。
- `LightCloud` 只在混合（hybrid）模式有效，光栅模式下用不了。
- `applyQuality(…, "auto")` 在高端笔记本上选 `ultra`，1440p 下超出 60 fps 预算；`high` 档在这个场景里反而比 `ultra` 慢（GI 和 TAA 开销）。
- 输入回放 `input=` 只从磁盘读，打包后的游戏读不到打包进 pak 的回放，所以 `golden.args` 和 `nova package --verify` 不能用回放，改成游戏自带的 `view=golden` / `view=tour` 脚本。`package.json` 这个文件名被打包器当成 npm 文件跳过（所以回放不要叫这个名字）。
- 偶发崩溃：打包记录和一次 `nova bench` 多次运行里各出现过一次渲染线程崩溃（`buildTopLevelAccelStruct` 里的访问违例，`d3d12-raytracing.cpp:2642`），重跑就消失，没有稳定复现。
- 本机上同时有其他进程用 GPU 时，`nova bench` 的 p95/p99 抖动很大，数据需要在安静的机器上复测。

## 文件

```
nova.json            项目配置（窗口、golden、package）
src/main.ts          入口：输入、镜头、天空、HUD、状态机
src/game.ts          规则（纯逻辑）
src/world.ts         关卡生成（纯逻辑）
src/bot.ts           自动驾驶机器人（测试和 nova sim 使用）
src/stage.ts         角色、敌人、碎片、传送门的画面
src/props.ts         地形和场景道具生成
src/fx.ts            粒子与冲击环
src/audio.ts         音效与音乐合成
src/geo.ts           几何小工具
ui/game.rml          全部界面
tests/game.test.ts   11 个测试
replays/             输入回放（带断言）
golden/default.png   黄金图
```
