# 任务：可调参数控制的纯色画面

在 nova 引擎里创建一个新的游戏项目（项目目录就是工作目录 `{workdir}`，引擎仓库在 `{repo}`）。

要求：

1. 窗口 1280x720，整个画面是一种纯色，由 GPU 着色器（Slang）填充，不是清屏色。
2. 注册三个可在运行时修改的参数：`color.r`、`color.g`、`color.b`，类型数字，范围 0 到 1，默认值依次为 0.2、0.4、0.8。
3. 画面颜色（线性值，直接写入 8 位 UNORM 纹理）随这三个参数变化，参数改变后下一帧画面就跟着变。
4. 外部工具要能通过引擎的控制接口（`ctl param.set` / `param.get`）修改它们。

完成标准：项目能用 `python {repo}\tools\nova.py run {workdir}` 运行，`python {repo}\tools\nova.py check {workdir}` 没有类型错误。
只能依靠 `{repo}` 里的文档和示例；不要修改引擎仓库。
