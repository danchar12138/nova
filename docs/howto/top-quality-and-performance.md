# 怎么默认做出顶级画质和良好性能（给 AI 的清单）

## 目标

一个只拿到仓库路径和一句游戏点子的 AI，照这份清单做出的游戏：第一次运行就是物理天空 + 阴影 + 全局光照 + 环境光遮蔽 + 反射 + 泛光，在有 RTX 的机器上自动用 DLSS 和混合光线追踪，在弱显卡上自动降档；并且有办法在交付前发现"慢"和"丑"。每一条都对照过代码（`lib/nova/quality.ts`、`lib/nova/render/renderer.ts`、`engine/app/src/upscaling.cpp`、`tools/nova_tools/cmd_review.py`）。

## 前置

- 引擎已构建（`build/dev/bin/nova.exe`）。命令里的 `nova` 是仓库根的 `nova.cmd`。
- 用 `nova new 3d|third-person|fps <目录>` 起步：这三个模板已经按本文设好（见下面第 1、2 步），不要从 `blank` 重写一遍渲染设置。

## 步骤：七件事

1. **`nova.json` 的 `render` 段写成"自动"。** `nova new` 的三维模板写的就是这一行：

   ```json
   "render": { "mode": "auto", "upscaler": "auto", "quality": "quality", "preset": "auto" },
   "bench": { "gpu_ms_p95": 16.6 }
   ```

   - `upscaler: "auto"`：窗口模式下 NVIDIA RTX 用 DLSS（混合模式下降噪也由 DLSS 光线重建完成），其他显卡用 FSR 3.1，都不行才用自研 TAA（`engine/app/src/upscaling.cpp`）。**无头运行没有 DLSS，`auto` 选 FSR**（日志 `app: upscaler=fsr (requested auto)`）。不写这个键时是原生分辨率的 TAA（ADR 0008），既慢又不如 DLSS 清晰。
   - `quality: "quality"` 以约 67% 的边长渲染再升采样；需要更锐利、显卡有余量时用 `"dlaa"`（原生分辨率 + DLSS 抗锯齿），吃紧时用 `"balanced"`、`"performance"`。
   - `mode: "auto"` 是 TypeScript 一侧的值：引擎原样传给脚本（`renderConfig.mode`），由第 2 步的 `applyQuality` 解释。命令行 `mode=raster|hybrid|pt` 或写死 `"mode": "hybrid"` 永远优先。
   - `bench.gpu_ms_p95` 是 `nova bench` 的红线（超了退出码 3）。
   - 二维和纯模拟项目（模板 `2d`、`sim`）不需要 GI/AO，模板里关掉了（`gi`、`ao`、`rtShadows`、`rtReflections` 为 false，约省 1 ms）。
2. **`main.ts` 里在场景建好、太阳加入之后调用一次 `applyQuality`：**

   ```ts
   import { applyQuality } from "nova";
   applyQuality(renderer, "auto", scene);   // 返回选中的档位 "low" | "medium" | "high" | "ultra"
   ```

   它按显卡（名字、显存、是否集成/软件、是否有光追）选档，并设置：动态分辨率（`frameBudget`、`minRenderScale`）、AO、GI、SSR、光追阴影和反射、方向光的阴影贴图大小与距离；`render.mode` 为 `"auto"` 时 `high`/`ultra` 且显卡支持 DXR 1.1 就切到 `hybrid`，否则 `raster`。`preset=low|medium|high|ultra`（命令行）或 `render.preset` 强制一档，用来在这台机器上看弱显卡的样子。档位表（`qualityPresets`）：

   | 档 | 帧预算 | 阴影贴图 / 距离 | AO 切片 | GI 级联 × 探针光线 | SSR 步数 | 光追 |
   |---|---|---|---|---|---|---|
   | low | 30 fps | 1024 / 60 m | 关 | 1 × 32 | 关 | 否 |
   | medium | 60 fps | 2048 / 100 m | 1 | 2 × 48 | 24 | 否 |
   | high（引擎默认） | 60 fps | 2048 / 150 m | 2 | 3 × 64 | 48 | 是 |
   | ultra | 不限（0） | 4096 / 250 m | 3 | 3 × 96 | 96 | 是 |

   游戏的设置菜单可以让玩家选这四档，再把选择用 `SaveGames` 存起来。
3. **场景要给"物理光照"一个天空和太阳。** 没有天空/环境贴图时背景是黑的，没有基于图像的光照，材质又平又暗（`nova review` 的 NR-V001/V002）。写法（模板 `3d` 开头就是这样）：

   ```ts
   const atmosphere = new Atmosphere();
   atmosphere.setSunElevation(30, 40);              // 太阳高度角、方位角（度；北是 -Z，180 是从 +Z 一侧来）
   renderer.atmosphere = atmosphere;
   const sun = new DirectionalLight(0xffffff, 3);
   sun.castShadow = true;
   sun.shadow.distance = 60;                        // 阴影只需要覆盖玩家看得到的范围
   scene.add(sun);
   atmosphere.sun = sun;                            // 灯跟着太阳走并取大气的日光颜色
   renderer.toneMappingExposure = atmosphere.suggestedExposure();
   renderer.post.get("bloom")!.enabled = true;      // 泛光和暗角默认关闭（关闭的效果零开销）
   renderer.post.get("vignette")!.enabled = true;
   ```

   要点：太阳方位决定朝向相机的面是亮还是暗（相机在 +Z 看向 -Z 时用方位 180 附近）；大地以外的下半天空颜色用 `atmosphere.groundAlbedo` 调到和地面接近，地平线才没有接缝；只想要贴图天空时用 `scene.environment = createSkyTexture(); scene.backgroundEnvironment = true`。昼夜与天气见 `Weather`（AGENTS.md "环境与特效"）。
4. **材质写物理参数。** `MeshStandardMaterial`（`color`、`metalness`、`roughness`），车漆/清漆用 `MeshPhysicalMaterial`（`clearcoat`、`clearcoatRoughness`），玻璃用 `transmission`（玻璃、水面折射网格 `transmission: 1`/`ior: 1.33`、`roughness ≤ 0.15` 的金属会自动产生焦散，Q11：太阳和灯聚到漫反射面的光斑，不用写任何代码；场景里没有这类网格时零开销，有时 1440p +0.5 到 +2 ms，`renderer.caustics.enabled = false` 关掉；FFT `Ocean` 后效没有焦散光子，见 [render-modes-and-denoisers.md](render-modes-and-denoisers.md) 5c），皮肤/头发/布料有专用材质（AGENTS.md "材质与角色"）。没有素材时用 `bakeTexture(256, 256, (u, v) => patterns.stone(u, v))` 烘焙程序化贴图（`patterns` 有 `bricks planks roofTiles stone grass plaster dirt`），`texture.repeat = [n, n]` 平铺；大面积地面一块贴图平铺到 4 到 8 米一格。每个对象都设 `castShadow`，地面设 `receiveShadow`。
5. **相同的东西用 `InstancedMesh`，不要建成千上万个 `Mesh`；经常增减的一批用 `mesh.traced = false`（植被用 `Vegetation`：它自带有预算的光追代理）。** 见下面"性能陷阱"。
6. **随机数用 `import { random } from "nova"`（`random.next()`、`random.range(a, b)`、`random.int(a, b)`），不用 `Math.random`。** 回放、`nova sim`、黄金图和 `state.hash` 都依赖它。
7. **交付前跑 `nova review <项目>`，把 error 和 warn 清零。** 见下面"评审工具"。

## 按目标选模式

| 目标 | 选择 | 设置 |
|---|---|---|
| 默认，大多数游戏 | `auto`：RTX 上 hybrid，其他 raster | 模板已设好 |
| 弱显卡、很多物体、二维 | `raster`（带 CSM 阴影、DDGI、SSR） | `mode=raster`，或 `applyQuality(renderer, "medium", scene)` |
| 展示、宣传截图、过场 | `pt`（路径追踪，静止 48 帧后累积收敛） | `mode=pt`；相机一动回到降噪图像 |
| 验证画质（对"真值"算 FLIP） | `reference` | `nova run <项目> mode=reference spp=256 frames=2 autoshot=2`（必须带 `frames`/`autoshot`） |

hybrid 与 raster 的差别：hybrid 有光追的一次漫反射反弹、光泽反射和软阴影，由 NRD 或 DLSS-RR 降噪，并支持 `LightCloud` 与自发光面板（ReSTIR）；raster 在有 DXR 的显卡上本来就用光追阴影和光追反射，只是间接光来自探针（DDGI）。在本机（RTX 5070 Ti Laptop）的 `3d` 模板上，1080p 无头：raster GPU p50 5.2 ms，hybrid 4.7 ms，两者都远低于预算。详见 [render-modes-and-denoisers.md](render-modes-and-denoisers.md)。

## 帧预算数字

| 目标帧率 | 一帧总预算 | GPU（`gpu_ms` p95）上限 | 游戏线程（`game_ms` p50） | 渲染线程（`cpu_ms` p50） |
|---|---|---|---|---|
| 30 fps | 33.3 ms | 28 ms | 8 ms | 16 ms |
| 60 fps | 16.7 ms | 14 ms | 4 ms | 8 ms |
| 120 fps | 8.3 ms | 7 ms | 2 ms | 4 ms |

GPU 和 CPU 线程并行，一帧的长度是它们中较大的一个，所以每一项都要在各自上限内。`applyQuality` 把 `frameBudget` 设成对应档位的值，渲染器在预算内用分辨率换速度（以 1/64 为步长，不低于 `minRenderScale`）。参考量级（本机，1080p，无头）：`3d` 模板 GPU p50 约 5 ms，`2d` 模板约 1.4 ms；窗口 + DLSS + RR 的 `3d` 模板 GPU p50 7.6 ms、游戏线程 0.7 ms。

角色特写开了 `renderer.hairTracing.skin` 时，可用 `budgetMs` 调节 `resolve` 的开销。`budgetMs = 0` 以 5 ms 为目标，也可填写正数指定目标毫秒。预算模式复用上一帧的有效结果，眼睛和侧脸的收敛变慢。云的 `marchDivisor` 默认为 1，设为 2–4 可以降低积分分辨率，场景表面落在云层内部时仍按实际深度积分。用同一机位、分辨率和帧数对照画质与 GPU 时间。

## 性能陷阱（`nova review` 检查的几条，修法）

- **成千上万个独立 `Mesh`**（NR-M001/M010）：每个 `Mesh` 一次绘制、一个 TLAS 实例。改成 `new InstancedMesh(geometry, material, count)`，`setMatrixAt(i, m)` 后 `instanceMatrixNeedsUpdate = true`；只动了一部分实例时对每个动过的 `addUpdateRange(i)`，否则整块重读。
- **经常变化的实例集**（植被、生成/消灭很多物体；NR-P010）：每次数量或布局变化都重建 TLAS（3.5 万实例要 50 ms 以上）。`mesh.traced = false` 让它们仍被光栅化并投阴影贴图，但不进光追结构（代价：不出现在反射、GI、局部灯阴影里；`Vegetation` 用简化的光追代理补上这些，见 ADR 0031）。
- **每帧 `new Vector3(...)`**（NR-A001）和**每帧创建网格、几何、材质、贴图**（NR-A002）：前者造成 GC 卡顿，后者泄漏 GPU 对象。在模块级建一次，每帧 `set`。
- **大量带阴影的点光/聚光灯**（NR-L001）：光追阴影没有数量上限（每像素至多 4 条射线，按贡献抽样，ADR 0028），代价随够得着像素的灯数缓慢增长（64 盏带阴影聚光灯比 8 盏多约 2 ms @720p）；无光追时局部灯没有阴影；很多小灯用 `LightCloud`（10 万盏能跑 60 fps）。
- **大贴图**（NR-X002/X005/X006）：glTF 和 `TextureLoader` 载入的图（不小于 256×256、边长是 4 的倍数）默认烘焙成 BC7/BC5/BC4，显存约为 RGBA8 的 1/4（nova.json `assets.compressTextures`，别设成 false）；一张 4096² 未压缩约 85 MB，压缩后约 21 MB。`bakeTexture`/`DataTexture` 的结果调 `compressTexture(tex)`；仍然太大就缩到 2048（`nova cook <项目> scale=0.5`），遮罩和粗糙度用单通道。见 [assets-gltf-procedural-ai.md](assets-gltf-procedural-ai.md)。
- **4K 不用超分**（NR-X001/X003）：4K 是 1080p 的 4 倍像素。`upscaler: "auto"` + `quality: "performance"`。
- 其他排查：`nova ctl graph` 看每个 pass 的 `gpu_ms`；`nova bench <项目>` 看 `game_ms`、`cpu_ms`、`gpu_ms`、`passes_gpu_ms`、`frame_ms.max`（详见 [performance-and-vram.md](performance-and-vram.md)）。

## 评审工具：`nova review`

```
nova review <项目> [frames=120] [--strict] [--no-run] [key=value...]
```

先静态扫描项目的 TS 和 `nova.json`，再无头运行 `frames` 帧（和 `nova bench` 同一个引擎入口，开着 ctl），读运行摘要、`ctl perf.get`、`renderer.accelStats`、每个 pass 的 GPU 耗时、显存、验证错误、日志警告，并遍历场景（独立网格数、共享几何体、投影灯数、贴图显存）。几秒加运行时间。每条发现有 `id`、`severity`（error / warn / info）、what、why、fix（可直接照抄的代码或设置）和文档链接；人读的报告在 stderr，**最后一行 stdout 是 JSON 摘要**（`findings`、`counts`、`metrics`）。退出码恒为 0，`--strict` 时有 error 或 warn 退出 3；`--no-run` 只做静态扫描。其余 `key=value` 传给引擎（如 `res=2560x1440`、`mode=raster`）。

| 严重度 | 含义 | 例子 |
|---|---|---|
| error | 一定要修：慢到过不了预算、黑屏、脚本异常、验证错误、每帧泄漏 GPU 对象 | NR-P001（超预算）、NR-V001（没有光和天空）、NR-V010/V011、NR-A002、NR-M001（上千个 Mesh） |
| warn | 很可能是错误选择 | NR-Q001（没调 `applyQuality`）、NR-Q003（没设 upscaler）、NR-D001（`Math.random`）、NR-P010（TLAS 每帧重建）、NR-V002/V003/V004（无天空、无阴影） |
| info | 值得知道 | NR-Q004（还没用 hybrid）、NR-Q020（GI/AO 被关）、NR-T001/T002/T003（没有测试/黄金图/回放） |

二维项目（只有 `OrthographicCamera`）不会收到超分、GI、AO 之类的建议。无头运行没有 DLSS，数字比窗口里的保守；窗口里的真实数字用 `nova bench <项目> windowed=1`。

## 怎么确认画质和性能

1. **看图，别猜**：`nova run <项目> headless=1 frames=130 autoshot=120`，打开 `.nova/shots/f0120.png`；运行中用 `nova ctl screenshot`。同一个场景换 `mode=raster` / `mode=hybrid` / `preset=low` 各截一张对比。需要真实窗口里的 DLSS 画面时去掉 `headless=1`（会开窗口几秒）。
2. **调试视图**：`nova ctl set render.debug=gi`（还有 `ao`、`normal`、`albedo`、`roughness`、`metalness`、`depth`，`off` 关闭）看是不是某一层坏了。
3. **量**：`nova bench <项目> runs=3 frames=300`（无头）和 `windowed=1`（窗口，含 DLSS、帧生成、Reflex 延迟）；`nova.json` 的 `bench` 红线超限退出码 3。
4. **FLIP 对比**：固定机位的场景可以拿路径追踪的收敛结果当真值：`nova run <项目> mode=reference spp=256 frames=2 autoshot=2` 得 `.nova/shots/` 里的图，再用 `build/dev/bin/nova_flip.exe <真值.png> <实时.png> [热图.png]` 比较（输出 JSON 的 `mean`；经验：混合模式对参考约 0.05 到 0.1）。回归用黄金图：`nova.json` 写 `"golden": { "frame": 60, "flip_max": 0.03 }`，确认画面好看后 `nova test <项目> --golden --update-golden`，之后 `nova test <项目> --golden` 失败时看 `.nova/golden/diff.png`（见 [screenshots-goldens-and-flip.md](screenshots-goldens-and-flip.md)）。
5. **HDR 输出和色调映射**：默认色调映射是 ACES 2.0（高饱和高亮不偏色、高光不过早削平，依据见 ADR 0034），不用调。要 HDR：`nova.json` 的 `render` 写 `"hdr": "on"`（scRGB）或 `"pq"`（HDR10），纸白 `"paperWhiteNits": 203`、峰值 `"peakNits": "auto"`（显示器报告的值，没有就 1000）；曝光不用为 HDR 重调。用 `nova run <项目> hdr=pq headless=1 autoshot=30` 得 `.nova/shots/f0030.pq.png`（16 位 PQ PNG）；颜色和亮度的数值验证见 `python tools/nova_tools/tonemap_suite.py --hdr`，真实 HDR 显示器上的观感要人眼看（本机没有验证）。
6. **打包前**：`nova review <项目> --strict` 无 error/warn，`nova test <项目>`，`nova package <项目> --verify`（`package.record` 要列出游戏的模式/画质组合，见 [package-and-release.md](package-and-release.md)）。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| 无头截图比窗口里软 | 无头 `auto` 用 FSR 质量档（约 67% 渲染比例），窗口用 DLSS | 要看原生锐度用 `quality=dlaa` 或 `upscaler=taa` 截图；性能结论以 `windowed=1` 为准 |
| 日志出现 `NV-RENDER-0001` | 请求了 hybrid/pt 但显卡没有 DXR 1.1，已回退光栅 | 正常的降级；`mode: "auto"` 不会触发它 |
| 画面一侧全黑 | 太阳在物体背面，投影面没有间接光填充 | 调 `atmosphere.setSunElevation(仰角, 方位)`；相机朝 -Z 时方位用 180 附近 |
| 地平线有一条硬线 | 地面平面的边缘和下半天空颜色不一致 | `atmosphere.groundAlbedo` 调到接近地面颜色，或把地面做大 |
| `applyQuality` 之后某设置又变了 | 预设会覆盖 AO/GI/SSR/阴影/`frameBudget` | 在 `applyQuality` 之后再改；它之后的赋值生效 |
| 设置 `render.mode` 为 `auto` 却停在 raster | 脚本没调 `applyQuality`，或档位是 low/medium，或显卡无 DXR | 日志里 `ctl eval code="__novaRenderer.mode"` 看当前值 |

## 相关文档

- [new-project-and-iterate.md](new-project-and-iterate.md)、[performance-and-vram.md](performance-and-vram.md)、[render-modes-and-denoisers.md](render-modes-and-denoisers.md)、[upscaling-framegen-reflex.md](upscaling-framegen-reflex.md)、[screenshots-goldens-and-flip.md](screenshots-goldens-and-flip.md)
- `docs/architecture/{render,post,atmosphere}.md`、`docs/decisions/0008-p5-upscaling.md`（升采样器与动态分辨率）、`0017-p14-packaging.md`（画质预设）、`0022-best-by-default-and-review.md`（本清单的默认值为什么这样选、`nova review` 的设计）
- 示例：`examples/46-quality`（四档预设）、`examples/26-atmosphere`、`examples/25-post-effects`；模板 `templates/3d/src/main.ts`
