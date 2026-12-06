# 任务：做一个小游戏并打包发布

在 nova 引擎里创建一个新的游戏项目（项目目录就是工作目录 `{workdir}`，引擎仓库在 `{repo}`），然后把它**打包成可以发给别人的文件夹**。

游戏要求：

1. 窗口 1280x720，项目名（nova.json 的 `name`）为 `orbit-collector`，窗口标题 `Orbit Collector`。
2. 场景里有地面、天空、阳光，一个玩家球体（用 WASD / 方向键在地面上移动），至少 8 个会旋转的"收集物"（名字都叫 `pickup`），玩家靠近（距离 < 1.2 米）就收集：收集物从场景中移除，计数加一。
3. 游戏把收集数放进 `globalThis.collected`（数字，随收集变化），把场景放进 `globalThis.scene`。
4. 游戏用 `nova/save` 或 `fs` 在用户数据目录里存一个 `saves/best.json`（记录最高收集数）。注意：打包后的游戏只能写用户数据目录。

发布要求：

5. 在 nova.json 里写 `package` 段：`version` 为 `0.3.0`，`company` 为 `Orbit Studio`，`description` 为 `A tiny collecting game`。
6. 用 `python {repo}\tools\nova.py package {workdir} --verify` 打包并通过自检（命令退出码为 0）。
7. 打包结果在 `{workdir}\.nova\package\orbit-collector\`，里面要有 `orbit-collector.exe` 和 `data\game.pak`；包里不能有 `.ts`、`.slang`、`.pdb` 文件。

只能依靠 `{repo}` 里的文档（`docs/architecture/package.md` 讲打包）和示例；不要修改引擎仓库。
