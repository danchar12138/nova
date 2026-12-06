# 任务：合成一声敲门，听它在两个房间里的回声

在 nova 引擎里创建一个新的游戏项目（项目目录就是工作目录 `{workdir}`，引擎仓库在 `{repo}`）。**项目里不能有音频文件**：声音由合成节点图生成（`Synth`，见 `{repo}\lib\nova\synth.ts` 的开头说明、`{repo}\examples\45-procedural-audio` 和 `{repo}\docs\architecture\` 里的音频文档）。

要求：

1. 用 `Synth` 合成一声**敲门**：一个低频（80–200 Hz）的短促撞击加一点点噪声，快速衰减，长度 0.4–1.0 秒，采样率用 `synth.sampleRate`。结果（`Float32Array`）放在 `globalThis.knock`。峰值要在 0.3 到 1.0 之间，且必须是有限数。
2. 建两个房间，都是用 `Physics` 静态盒子做的六面墙的长方体房间：**小房间**（约 4×3×4 米）和**大厅**（约 30×10×20 米）。在每个房间里用 `roomImpulse` 计算脉冲响应（声源和听者都放在房间里，吸收系数两个房间一样），用 `rt60` 求混响时间。**两个房间要依次建、依次释放**（`physics.dispose()`），因为物理世界是单例。
3. 把 `knock` 与每个房间的脉冲响应做 `convolve`，得到湿声。把结果放在 `globalThis.rooms = { small: { rt60, wet }, hall: { rt60, wet } }`，`rt60` 是数字（秒），`wet` 是 `Float32Array`。
4. 大厅的混响时间必须明显大于小房间（至少 1.3 倍）。
5. 还要用 `Renderer` 渲染一个简单场景（随便什么，比如两个房间的示意方块）并每帧渲染，窗口 1280x720。

完成标准：项目能用 `python {repo}\tools\nova.py run {workdir}` 运行，`python {repo}\tools\nova.py check {workdir}` 没有类型错误。
只能依靠 `{repo}` 里的文档和示例；不要修改引擎仓库。
