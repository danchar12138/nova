# 任务：画质选项

在 nova 引擎里创建一个新的游戏项目（项目目录就是工作目录 `{workdir}`，引擎仓库在 `{repo}`）：一个有画质设置的小场景。

要求：

1. 窗口 1280x720，场景有地面、天空、阳光（带阴影）、至少 20 个物体；相机固定，能看到物体和阴影。
2. 提供四档画质：`low`、`medium`、`high`、`ultra`，按键 `1`、`2`、`3`、`4` 切换（按键切换后立即生效）；按 `0` 切到"自动"（按显卡自动选择）。
3. 在 `globalThis` 上暴露：`renderer`（渲染器）、`scene`、`setQuality(name)`（`name` 为四档之一或 `"auto"`，返回实际生效的档位）、`currentQuality()`（返回当前生效的档位名）。
4. 启动时默认用 `"auto"`。四档之间必须真的不同：至少环境光遮蔽、全局光照、阴影贴图大小中的两项随档位变化。
5. 游戏把玩家选的档位用 `nova/save` 记下来（下次启动时恢复；命令行 `preset=` 或 nova.json 里的 `render.preset` 给出时以它们为准——引擎已经支持，见文档）。

只能依靠 `{repo}` 里的文档和示例（`docs/architecture/` 里有画质预设的说明，`examples/46-quality`）；不要修改引擎仓库。
完成标准：`python {repo}\tools\nova.py run {workdir}` 可运行，`python {repo}\tools\nova.py check {workdir}` 没有类型错误。
