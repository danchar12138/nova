# 任务：被光照亮的红色球体

在 nova 引擎里创建一个新的游戏项目（项目目录就是工作目录 `{workdir}`，引擎仓库在 `{repo}`）。

要求：

1. 窗口 1280x720，用引擎的三维场景 API（`Scene`、`PerspectiveCamera`、`Renderer` 等）显示一个场景。
2. 场景里有：一个半径 1 米的红色球体（材质是红色，不是自发光），球心在 (0, 1, 0)；一个灰色的水平地面；纯蓝色的背景（`scene.background`）；一盏方向光，从画面的**左上方**照向球体，使球体的左侧比右侧亮。
3. 相机在 (0, 1.2, 5) 看向球心，垂直视角 50 度。
4. 画面持续渲染（每帧调用渲染器），不需要交互。

完成标准：项目能用 `python {repo}\tools\nova.py run {workdir}` 运行，`python {repo}\tools\nova.py check {workdir}` 没有类型错误。
只能依靠 `{repo}` 里的文档和示例；不要修改引擎仓库。
