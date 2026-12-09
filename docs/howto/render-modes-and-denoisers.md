# 怎么选渲染模式、降噪器和调试视图

## 目标

在光栅（raster）、混合光追（hybrid）、实时路径追踪（pt）、参考路径追踪（reference）之间选择并切换；选降噪器；单独开关 DDGI、光追阴影、光追反射、GTAO、SSR；用调试视图看中间结果；套用画质预设。

## 前置

- hybrid、pt、reference 需要 DXR 1.1（`nova doctor` 的 `DXR 1.1` 一行为 yes）。没有时：命令行 `mode=` 或 nova.json 的 `render.mode` 回退光栅，并在日志里写含 `NV-RENDER-0001` 的 `mode=hybrid needs a GPU with DXR 1.1 ray queries ... rendering in raster mode`；运行中 `renderer.mode = "pt"` 则抛 `NV-RENDER-0001`。
- 光栅模式在有 DXR 的卡上默认也用光追阴影和光追反射，没有光追时回退 CSM + PCSS 和 SSR。
- DLSS 光线重建（RR）只在窗口 + DLSS + RTX 时可用；无头运行只有 NRD。

## 步骤

1. 选模式（启动时）：

   ```
   python tools/nova.py run examples/32-hybrid mode=hybrid denoiser=nrd
   python tools/nova.py run examples/34-path-tracing mode=pt
   ```

   `mode=raster|hybrid|pt|reference`。写进 nova.json：`"render": { "mode": "pt", "denoiser": "nrd" }`（示例 32、34 就是这样）。
2. 运行中切换（四种模式互切不泄漏资源，ADR 0013 第 10 条）：

   ```
   python tools/nova.py ctl set render.mode=hybrid
   python tools/nova.py ctl eval code="__novaRenderer.mode = 'pt'"
   ```

   脚本里 `renderer.mode = "pt"`。
3. 降噪器（hybrid 和 pt 用）：`denoiser=auto|rr|nrd`，nova.json 键同名，运行时 `nova ctl set render.denoiser=nrd`。`auto` = 窗口 + DLSS + RTX 用 DLSS RR，否则 NRD。请求 `rr` 但条件不满足时日志出现 `NV-RENDER-0004: denoiser=rr needs DLSS on an RTX GPU; using NRD`。
4. 辐射缓存：`renderer.radianceCache.enabled`（默认开，pt 与 hybrid；ctl `render.radianceCache`）、`cellSize`（0.2 m）、`lodDistance`（12 m）、`capacity`（2^20 项 = 40 MB）；画质度量套件 `python tools/nova_tools/quality_suite.py`（`bench/scenes/q-gi`）。
5. 路径追踪参数：`renderer.pt.bounces`（默认 3，范围 1 到 16 经 ctl）、`renderer.pt.accumulate`（默认开）、`accumulateAfter`（48 帧）。nova.json：`ptBounces`、`ptAccumulate`、`ptAccumulateAfter`。`nova ctl set render.pt.bounces=5`。
5b. 镜子、铬球、金属地板里的反射（Q8，ADR 0030）：hybrid 和带光追反射的 raster 里，反射射线命中光滑表面会继续（镜面套镜面），段数 `renderer.reflectionBounces`（默认 8；nova.json `render.reflectionBounces`；ctl `render.reflectionBounces`；0 回到旧的单次命中）。只有镜面/金属占大块画面的场景才有可见开销（1440p 实测 +2.5 到 +6.3 ms），预算紧时调到 2–3。焦散（太阳或灯经镜子、铬球、玻璃、水面网格聚到漫反射面的光）由光子图画（Q11，ADR 0033，见 5c）。度量：`python tools/nova_tools/quality_suite.py --scene mirror`（`bench/scenes/q-mirror`，`--flags rb0` 是旧行为）。
5c. 焦散（Q11，ADR 0033）：场景里有光滑金属（`metalness > 0.5` 且 `roughness ≤ 0.15`）或透射（`transmission > 0.5`，水用折射网格：`transmission: 1`、`ior: 1.33`）的网格时自动启用，hybrid、光追光栅、pt、reference 都有；没有这类网格的场景没有任何开销。`renderer.caustics.enabled`（默认 true；nova.json `render.caustics`；ctl `render.caustics`）、`photons`（每帧 131072，调大更平滑）、`cellSize`（0.03 m，水池这类细焦散线调到 0.02 到 0.025）、`history`（32 帧，动态灯/投射体的焦散拖尾）。开销 1440p 实测 +0.5 到 +2.1 ms（光子 pass 0.2 到 0.7 ms 加每个漫反射像素读图）；预算紧时调小 `photons` 或 `renderer.caustics.enabled = false`。FFT `Ocean` 后效不在光追场景里，没有焦散光子（它自带解析的海底焦散图样）；要水池式的真焦散就用折射网格。度量：`quality_suite.py --scene mirror` 的 `caustic-chrome/-mirror/-glass/-pool` 四个机位。
5a. 皮肤与头发（ADR 0029）：`SkinMaterial` 在 raster/hybrid 里走屏幕空间次表面，`renderer.subsurface.enabled`（默认开）、`scale`（默认 1，剖面宽度倍数），ctl `render.sss`；关掉退回 BSDF 的包裹漫反射。pt 与参考不用它，走体积随机游走。发丝用 `HairMaterial` + `Hair`；厘米级的场景（头、手）把 `renderer.ao.radius` 设成几厘米。度量：`python tools/nova_tools/quality_suite.py --scene skin`（机位 face、eye、hair、profile）。
6. 单项开关（`nova ctl param.list` 列出全部 `render.*`）：

   ```
   python tools/nova.py ctl set render.gi=false render.ao=false render.rtShadows=false render.rtReflections=false render.ssr=true render.rtGi=false
   ```

   开关参数的值写 `true`/`false`（ctl 按 JSON 解析，写 `off` 会被当成字符串而报类型错误）；命令行 `gi=on|off` 只管 DDGI；nova.json 里 `rtShadows`、`rtReflections`、`rtGi` 是布尔，`gi`、`ao`、`ssr`、`restir` 是设置对象，例如 `"gi": { "cascades": 2, "raysPerProbe": 32 }`。示例 33 只开光追反射，阴影用阴影贴图。
6. 调试视图：命令行 `debug=<视图>`，运行中 `nova ctl set render.debug=normal`，`render.debug=off` 关闭，脚本里 `renderer.debugView = "gi"`。视图名：`normal albedo material position uv instance triangle geometric-normal gi gi-coverage ao emission depth motion decals roughness metalness occlusion opacity`；名字错误抛 `NV-CTL-0001` 并列出可选值。
7. 画质预设：`applyQuality(renderer, "auto", scene)`（`import { applyQuality } from "nova"`），`preset=low|medium|high|ultra`（或 nova.json `render.preset`）覆盖自动检测。四档设置了 AO、GI、SSR、阴影贴图大小、`frameBudget`、`minRenderScale` 和光追阴影/反射开关，其中 `low` 和 `medium` 关光追，`high` 是引擎默认。注意预设会设置 `frameBudget`（low 30 fps、medium/high 60 fps、ultra 为 0）。示例 46。

## 怎么确认成功

- `nova ctl eval code="__novaRenderer.mode"` 返回当前模式；`nova ctl param.get key=render.mode`。回退到光栅时它是 `raster`。
- `nova ctl graph`：hybrid/pt 的 pass 里有 `restir`、`hybrid`；pt 另有 `ptaccum`、`ptshow`；raster 没有。每个 pass 带 `gpu_ms`。
- pt 静止累积：`nova ctl eval code="__novaRenderer.ptSamples"` 随帧数增长，相机一动归零；到 `accumulateAfter`（48）后画面从降噪图换成累积平均。
- 光追是否在工作：`__novaRenderer.accelStats` 返回 `{ tlas: "none"|"update"|"build", blasBuilds, blasRefits, skipped }`；静态场景稳态应是 `none`/`update`，每帧都是 `build` 说明有 churn 实例（见 performance-and-vram.md）。
- `nova ctl screenshot` 后看图；`debug=gi` 看探针光、`debug=gi-coverage` 看覆盖。

## 每种模式的代价和已知限制

测量值都来自参考机 RTX 5070 Ti Laptop（ADR 里的数字，换机器会变）：

- **raster**：默认带 DDGI、GTAO、光追阴影/反射。Sponza 全功能 84 fps，只开 P4 基线功能约 254 fps（ADR 0018 第 8 条）。限制：虚拟网格不进光追（光栅模式下没有代理）；贴花和折射只在光栅（ADR 0010）。
- **hybrid**：窗口 + DLSS 质量 1440p：B2 67 fps、B4 69 fps（ADR 0012）。NRD 路径没有 SIGMA，阴影半影比 RR 软；ReSTIR 不逐像素确定（黄金图容差 0.09）；没有 BLAS 压缩。
- **pt**：B2 DLSS 性能档 1440p 渲染 95 fps（ADR 0013）；路径在最大反弹处终止在辐射缓存里（`renderer.radianceCache`，默认开，ADR 0026；关掉则截断，间接光偏暗）；发光面板在二次顶点只靠 BSDF 撞到，噪声大；没有 ReSTIR GI/PT 复用、NRC、OMM、SER。
- **reference**：累积式，`mode=reference spp=N frames=2 autoshot=2` 缺 `frames`/`autoshot` 则不退出（pitfalls 42）；轨道相机永远不收敛；不含蒙皮网格、贴花、折射。
- 虚拟网格在 hybrid/pt 经按视角大小选的代理进加速结构（2048/16384/131072 三角形三级，`VirtualGeometry.bake`/`bakeMeshes` 的容器；`open` 的没有；参考追踪器用完整网格，ADR 0031）；植被经有预算的简化光追代理进反射、GI、局部灯和太阳阴影；自定义 `SlangMaterial` 只走前向遍（ADR 0019"没做的"）；你自己设 `traced=false` 的网格光线看不到，只有太阳阴影的补充阴影图。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| 请求 hybrid/pt 却是光栅 | 没有 DXR 1.1 | `nova doctor`；日志 `NV-RENDER-0001` |
| hybrid 画面带噪、日志 `NV-RENDER-0004` | 降噪器调用失败（NRD 或 RR），显示未降噪图 | 看日志里的调用名和结果；试 `denoiser=nrd` |
| `denoiser=rr` 无效 | 无头或非 RTX | 用 `nrd`，或去掉 `headless=1` 并加 `upscaler=dlss` |
| pt 永远不收敛 | 相机在动、灯在变、`pt.accumulate=false` | 固定相机；检查 `ptSamples` 是否一直被清零（pitfalls 44、61） |
| `bounces=0` 之类异常 | `ptBounces` 必须 ≥ 1（pitfalls 63） | ctl 范围是 1 到 16 |
| `render.debug` 报 `NV-CTL-0001` | 视图名不在列表里 | 用上面的名字 |
| 切换模式后 `NV-LEAK-0001` | 某对象 `dispose()` 没释放管线（pitfalls 92） | 修 `dispose()` |
| DDGI 地面星形亮斑 | 探针落在整数坐标（pitfalls 41，已用偏移修复） | 勿改 `kDdgiGridOffset` |
| 光追阴影看不到某网格 | `castShadow = false` 或 `traced = false`（植被：超出 `rayDistance`/`rayBudget` 的植物没有代理） | 改标志或调植物的 `rayDistance`/`rayBudget`；DDGI 和参考追踪器仍看到 `castShadow=false` 的网格，参考追踪器也看 `traced=false` 的网格 |

## 相关文档

- `docs/architecture/render.md`、`docs/architecture/post.md`、`docs/architecture/ctl.md`
- `docs/decisions/0010-p7-render.md`、`0012-p9-hybrid-rt.md`、`0013-p10-path-tracing.md`、`0018-p15-release.md`、`0019-post-1.0-fixes.md`
- `docs/errors.md`（`NV-RENDER-0001`、`NV-RENDER-0004`、`NV-CTL-0001`）
- `docs/third-party/nrd.md`、`docs/third-party/streamline.md`、`docs/third-party/nvrhi.md`
- 示例 `examples/32-hybrid`、`33-rt-reflections`、`34-path-tracing`、`46-quality`，演示 `demos/open-world`（按 1/2/3 切换三种模式）
