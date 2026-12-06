# ADR 0016：P13 程序化与 AI 素材管线的实现选择与偏离

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。

## 背景

PLAN §12.16 的 P13 要求：`nova/procgen`（SDF 建模、网格构造器、CPU 与 GPU 一致的噪声、程序化材质函数、散布与放置规则、程序化动画辅助）、程序化音频合成节点、Steam Audio 光线追踪声学、`nova asset gen <生成器> <request.json>` 与插件协议（§7.5）、mock 生成器、ComfyUI 与图生 3D 适配器示例、完整的素材验证报告。验收 P13-1…4：纯程序化场景（AI 只用 TS 做风格化村庄）、CPU 与 GPU 噪声一致、mock 生成器全流程、有问题素材集的验证报告点名每个具体问题。

## 与计划字面不同的地方

1. **没有 Steam Audio，声学是自己的光线追踪**：`roomImpulse(physics, 声源, 听者, 选项)` 从声源向各方向发射射线，在 Jolt 物理几何上镜面反弹（吸收系数每次反弹衰减能量），射线穿过听者球时把剩余能量按到达时间记进回声图，再用回声图调制噪声得到脉冲响应；`convolve`（FFT）施加，`rt60`（Schroeder 反向积分）读混响时间。理由：Steam Audio 是一个很大的第三方二进制依赖（几十 MB，另有自己的场景表示和 HRTF 数据），而这里需要的是"声学随几何变化"这个性质，物理世界的射线查询已经提供几何；自己的实现可以被测试（小石室 rt60 约 0.4–0.5 s，大厅约 1.5–2 s，吸收系数不变）并在纯 TS 里完成。代价：离线计算（6000 条射线约几十毫秒到几百毫秒），不是每帧实时；没有 HRTF 双耳渲染（空间音频的方位、衰减、遮挡仍是 P6 的 `AudioSystem`）；没有衍射。
2. **SDF 网格提取在 CPU**：`sdfToGeometry` 用 surface nets（一个格子一个顶点，法线来自场梯度）在 CPU 上采样距离场，得到普通的 `BufferGeometry`。理由：程序化建模是加载阶段做一次的事（分辨率 30–60 的网格十几毫秒），结果是和其他网格一样的几何，可以进光栅、光追、阴影和物理；GPU 提取没有这个收益，只增加管线复杂度。需要每帧变化的体积用 P12 的 `GasSimulation`。
3. **程序化材质函数是 Slang 库 + CPU 烘焙**：`lib/shaders/nova/procmat.slang`（三平面权重、噪声分层、磨损掩码、棋盘、砖）供自写 Slang 材质调用；TS 侧 `bakeTexture` + `patterns` 把任意 `(u, v) → 颜色` 函数烘焙成 `DataTexture`。没有"节点图材质编辑器"（违反 D1）。烘焙后是普通的贴图材质，所以四种渲染模式（光栅、混合、路径追踪、参考）一致。
4. **噪声的一致性靠同一算法，不靠把 CPU 代码编译到 GPU**：`noise.ts` 和 `noise.slang` 是同一个算法的两份实现（PCG3D 整数哈希、五次平滑、改进版 Perlin 的 16 个梯度、Worley 的 3×3×3 邻域），`compareNoise`（GPU 计算着色器）在运行时验证它们一致；实测最大误差 7.2e-7，验收容差 2e-3。
5. **验证报告用 Python 实现，是引擎烘焙报告的超集**：`nova cook` 的 C++ 报告（`scale-large`、`axis`、`missing-texture` 等 15 个代码）保持不变（`docs/architecture/asset.md`）；`tools/nova_tools/asset_validate.py` 对 glTF/GLB、PNG/JPEG、WAV 做更多检查（NaN 顶点、越界索引、退化三角形、缺法线/UV/切线、贴图空白/非 2 的幂/法线图不是法线、音频静音/削波/直流偏移…共 37 条规则，规则表 `RULES` 就是文档）。理由：验证要能在**导入前**、对任何生成器的输出运行，不依赖引擎已编译，也要能被生成器的作者当成独立工具；阈值与引擎烘焙报告一致。
6. **ComfyUI 与图生 3D 适配器是可选示例，不在自动验收里**：`tools/asset_gen/{comfyui_adapter,image_to_3d_adapter}.py` 按协议实现，但需要用户本机有 ComfyUI 服务和图生 3D 服务；验收只测它们在服务不可用时给出 `{"ok": false, "error": ...}` 的干净失败（退出码 1，不挂起、不弹窗），协议本身由 mock 生成器端到端覆盖。
7. **程序化动画辅助是最小集**：弹簧（`springStep`、`Spring`、`SpringVec3`）和程序化步态（`ProceduralGait`：脚的落点与摆动进度），不包含完整的程序化角色动画系统（P11 的运动匹配与 IK 已覆盖角色）。

## 采纳的设计

- **`nova asset gen` 的协议**：请求 JSON（`id`、`type`: texture|model|audio、`prompt`、`seed`、`params`）从 stdin 交给生成器，引擎加上绝对路径的 `output_dir`；生成器写文件并在 stdout 最后一行打印 JSON 清单（`ok`、`files[{path, kind}]`、`meta`）。引擎校验请求、拒绝越出输出目录的清单路径、超时（默认 600 s）、导入到 `<项目>/assets/generated/<id>/`、写 `<id>.meta.json`（请求、生成器、耗时、时间）、对 glTF 运行 `nova cook`、验证每个文件并写 `<id>.validation.json`；验证有错误退出码 2。
- **mock 生成器是协议的参考实现**：纯 Python（numpy）合成贴图、带贴图的 glTF 模型（盒、圆柱、球、塔）和 WAV，种子决定结果。`tools/asset_gen/glbwriter.py` 是一个很小的 GLB 写入器，也被素材集生成器使用。
- **故意有问题的素材集**（`tools/nova_tools/asset_samples.py`）：每种错误一个文件（尺度、朝向、材质、缺 UV/法线/贴图、NaN、越界索引、退化三角形、空模型、损坏文件、空白贴图、非 2 的幂、假法线图、损坏 PNG、静音/削波/直流偏移的声音）加 3 个干净的对照文件（不能有任何警告），验收检查每个文件的报告点名了预期的全部规则代码。
- **P13-1 的验收**：AI 任务 t23（新会话，只用代码做村庄：≥ 10 栋房子、≥ 60 棵实例化的树、SDF 网格、烘焙贴图、无外部素材文件、每帧 ≤ 16 ms，检查脚本还检查房屋间距、宽度多样、画面不黑不平），加上示例 43 的性能（无头帧间隔 p99）和截图；AI 任务 t24 检查合成的敲门声和两个房间的混响时间（大厅 ≥ 小房间的 1.3 倍）。

## 测量（RTX 5070 Ti Laptop）

| 项目 | 结果 |
|---|---|
| CPU 与 GPU 噪声（4096 个点，6 个函数） | 最大误差 7.2e-7（容差 2e-3） |
| 示例 43（15 栋房子、约 800 棵树、约 170 个网格，阴影、GI） | 无头帧间隔 p99 5.6 ms |
| 混响时间（吸收 0.08/0.35） | 小石室 0.51 s，大厅 1.50 s |
