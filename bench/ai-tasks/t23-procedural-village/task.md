# 任务：只用代码做一个风格化村庄

在 nova 引擎里创建一个新的游戏项目（项目目录就是工作目录 `{workdir}`，引擎仓库在 `{repo}`）。**项目里不能有任何外部素材文件**：没有 glTF/GLB 模型，没有 png/jpg 贴图，没有音频文件。所有几何、贴图、布局都由 TypeScript 代码程序化生成（引擎有程序化库 `nova/procgen`：噪声、SDF 建模、网格构造器、散布规则、程序化贴图，见 `{repo}\docs\architecture\` 和 `{repo}\examples\43-village`、`44-procgen`）。

要求：

1. 窗口 1280x720，有天空和阳光（带阴影），一个由**噪声生成的起伏地面**。
2. 至少 **10 栋房子**，每栋是一个 `Group`，`name` 设为 `"house"`，由墙、屋顶等多个网格组成；房子要有**不同的大小**（宽度至少有 3 种不同值）。房子的位置用**散布规则**（`scatter` 或泊松圆盘采样）决定，彼此间距不小于 8 米。
3. 至少 **60 棵树**（用 `InstancedMesh` 实例化），树冠和岩石之一要用 **SDF 建模再提取网格**（`sdfToGeometry`）。
4. 至少两种材质用**程序化烘焙的贴图**（`bakeTexture` + `patterns`）。
5. 相机从高处俯瞰村庄，画面里能看到房子和树。
6. 把场景放在 `globalThis.scene`，渲染器放在 `globalThis.renderer`，供检查脚本读取。
7. 每帧渲染要快：无头运行下平均每帧不超过 16 ms。

完成标准：项目能用 `python {repo}\tools\nova.py run {workdir}` 运行，`python {repo}\tools\nova.py check {workdir}` 没有类型错误。
只能依靠 `{repo}` 里的文档和示例；不要修改引擎仓库。
