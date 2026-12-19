# 最高画质与可选性能检查

当前目标与范围见 [唯一计划](../roadmap-look.md)。下文是按需采用的渲染与性能方法，未在项目明确约定的题材、机位或 FPS 不构成交付要求。默认从开放 v2 简报与最小可运行版本开始。

## 质量目标优先级

Nova 不以捆绑扫描资产库换取开箱内容。它通过简报、领域方法、程序化语法、资产检查和可选的用户自有资源导入来引导 AI 做出可信内容，保持引擎核心轻量。`low`/`medium`/`high`/`ultra` 是跨电脑固定的参数档位：硬件检测不改变档位，帧预算不驱动自动降分辨率，渲染路径不因不支持而静默回退。帧率偏好与质量档分开选择；性能照常测量并披露，但不作为自动降质许可。详见 [ADR 0044](../decisions/0044-quality-ceiling-and-lightweight-content.md) 和[唯一计划](../roadmap-look.md)。

`applyQuality(..., "auto")` 只采用命令行或项目中明确配置的档位；没有配置时固定为 `high`，不读取显卡能力来降档。默认模板使用 `raster + TAA + high`，用于跨设备可复现的起点。要比较其他渲染路径，必须显式选择相同的模式、分辨率、抗锯齿/超分和内容条件；设备不支持指定路径时报告失败，不得换成另一种路径继续冒充同一配置。`high` 和 `ultra` 的光追设置要求 DXR 1.1；不支持时可由用户明确选择较低档，不能自动选择。

## 目标

当前三维模板提供天空、阴影、GI、AO、反射等起步设置，并使用固定的 raster/TAA 基线。AI 应按需求构建可信内容并验证画面；硬件能力差异需报告，不能自动降档或静默换用较低质量路径。当前实现对应代码（`lib/nova/quality.ts`、`lib/nova/render/renderer.ts`、`engine/app/src/upscaling.cpp`、`tools/nova_tools/cmd_review.py`）。

## 前置

- 引擎已构建（`build/dev/bin/nova.exe`）。命令里的 `nova` 是仓库根的 `nova.cmd`。
- 用 `nova new 3d|third-person|fps <目录>` 起步：这三个模板已经按本文设好（见下面第 1、2 步），不要从 `blank` 重写一遍渲染设置。

## 步骤：七件事

1. **固定渲染比较条件。** `nova new` 的三维模板使用：

   ```json
   "render": { "mode": "raster", "upscaler": "taa", "quality": "quality", "preset": "high" }
   ```

   - `upscaler: "auto"`：窗口模式下 NVIDIA RTX 用 DLSS（混合模式下降噪也由 DLSS 光线重建完成），其他显卡用 FSR 3.1，都不行才用自研 TAA（`engine/app/src/upscaling.cpp`）。**无头运行没有 DLSS，`auto` 选 FSR**（日志 `app: upscaler=fsr (requested auto)`）。不写这个键时是原生分辨率的 TAA（ADR 0008），既慢又不如 DLSS 清晰。
   - `quality: "quality"` 以约 67% 的边长渲染再升采样；需要更锐利、显卡有余量时用 `"dlaa"`（原生分辨率 + DLSS 抗锯齿），吃紧时用 `"balanced"`、`"performance"`。
   - 默认模板明确选 `mode: "raster"` 和 `upscaler: "taa"`，避免硬件自动选择不同路径。使用 `hybrid`、`pt` 或其他超分器时应显式配置；设备不支持显式请求的模式会报错，不退回 raster。
   - `bench.gpu_ms_p95` 是项目在 `nova bench` 中声明的项目级预算（超了退出码 3），不是全引擎的通用 FPS 契约；最高画质上限测试应单独记录，不为过线静默降质。
   - 二维和纯模拟项目（模板 `2d`、`sim`）不需要 GI/AO，模板里关掉了（`gi`、`ao`、`rtShadows`、`rtReflections` 为 false，约省 1 ms）。
2. **`main.ts` 里在场景建好、太阳加入之后调用一次 `applyQuality`：**

   ```ts
   import { applyQuality } from "nova";
   applyQuality(renderer, "auto", scene);   // 返回选中的档位 "low" | "medium" | "high" | "ultra"
   ```

   它应用固定的 AO、GI、SSR、光追阴影/反射参数，以及方向光阴影贴图大小和距离；不按显卡选择档位、不设置 FPS 预算、不切换渲染模式。`preset=low|medium|high|ultra`（命令行）或 `render.preset` 显式选择档位。档位表（`qualityPresets`）：

   | 档 | FPS 预算 | 阴影贴图 / 距离 | AO 切片 | GI 级联 × 探针光线 | SSR 步数 | 光追 |
   |---|---|---|---|---|---|---|
   | low | 关闭（0） | 1024 / 60 m | 关 | 1 × 32 | 关 | 否 |
   | medium | 关闭（0） | 2048 / 100 m | 1 | 2 × 48 | 24 | 否 |
   | high（固定默认） | 关闭（0） | 2048 / 150 m | 2 | 3 × 64 | 48 | 是 |
   | ultra | 关闭（0） | 4096 / 250 m | 3 | 3 × 96 | 96 | 是 |

   游戏的设置菜单可以让玩家选这四档，再把选择用 `SaveGames` 存起来。性能目标、输出分辨率和超分/动态分辨率是独立设置，不得静默更改档位。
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
| 可重复的默认运行 | `raster` + 原生 TAA；档位固定为 `high` | 三维模板已设好 |
| 明确选择较轻的效果组合 | `raster` + 指定档位 | `mode=raster preset=medium`；不会因显卡自动选择 |
| 展示、宣传截图、过场 | `pt`（路径追踪，静止 48 帧后累积收敛） | `mode=pt`；相机一动回到降噪图像 |
| 验证画质（对"真值"算 FLIP） | `reference` | `nova run <项目> mode=reference spp=256 frames=2 autoshot=2`（必须带 `frames`/`autoshot`） |

验证天空或空气透视时，把与游戏相同的 `Atmosphere` 赋给 `renderer.atmosphere` 并保持 `lightScene=true`：`reference` 将追踪球壳与层外太阳，不使用实时天空贴图或空气透视后效。雾场另设 `renderer.reference.fog = renderer.fog`（可运行示例：`examples/27-fog`）。做线性能量验证时显式关闭 `renderer.reference.maxRadiance` 的样本钳位（设为 `0`），选择能让太阳不超过半浮点输出范围的曝光，再读线性 `sceneColor`；不要用显示编码的截图推断光照的绝对值。

hybrid 与 raster 的差别：hybrid 有光追的一次漫反射反弹、光泽反射和软阴影，由 NRD 或 DLSS-RR 降噪，并支持 `LightCloud` 与自发光面板（ReSTIR）；raster 的光追阴影/反射需由档位和设备能力分别启用，间接光来自探针（DDGI）。历史测量：本机（RTX 5070 Ti Laptop）的 `3d` 模板 1080p 无头 raster GPU p50 5.2 ms、hybrid 4.7 ms；模式和硬件不同，数字不能视为普遍预算。详见 [render-modes-and-denoisers.md](render-modes-and-denoisers.md)。

## 帧预算数字

| 目标帧率 | 一帧总预算 | GPU（`gpu_ms` p95）上限 | 游戏线程（`game_ms` p50） | 渲染线程（`cpu_ms` p50） |
|---|---|---|---|---|
| 30 fps | 33.3 ms | 28 ms | 8 ms | 16 ms |
| 60 fps | 16.7 ms | 14 ms | 4 ms | 8 ms |
| 120 fps | 8.3 ms | 7 ms | 2 ms | 4 ms |

GPU 和 CPU 线程并行，一帧的长度是它们中较大的一个。表格是项目自行声明性能目标时的预算换算参考，`applyQuality` 不设置这些预算；如启用 `frameBudget` 动态分辨率，它是显式的独立用户选择，且不得改变当前质量档记录。参考量级（历史测量，本机，1080p，无头）：`3d` 模板 GPU p50 约 5 ms，`2d` 模板约 1.4 ms；窗口 + DLSS + RR 的 `3d` 模板 GPU p50 7.6 ms、游戏线程 0.7 ms。不同超分器/分辨率的结果不可直接当成同一画面条件比较。

角色特写开了 `renderer.hairTracing.skin` 时，可用 `budgetMs` 调节 `resolve` 的开销。`budgetMs = 0` 以 5 ms 为目标，也可填写正数指定目标毫秒。预算模式复用上一帧的有效结果，眼睛和侧脸的收敛变慢。云的 `marchDivisor` 默认为 1，设为 2–4 可以降低积分分辨率，场景表面落在云层内部时仍按实际深度积分。用同一机位、分辨率和帧数对照画质与 GPU 时间。

## 性能陷阱（`nova review` 检查的几条，修法）

- **成千上万个独立 `Mesh`**（NR-M001/M010）：每个 `Mesh` 一次绘制、一个 TLAS 实例。改成 `new InstancedMesh(geometry, material, count)`，`setMatrixAt(i, m)` 后 `instanceMatrixNeedsUpdate = true`；只动了一部分实例时对每个动过的 `addUpdateRange(i)`，否则整块重读。
- **经常变化的实例集**（植被、生成/消灭很多物体；NR-P010）：每次数量或布局变化都重建 TLAS（3.5 万实例要 50 ms 以上）。`mesh.traced = false` 让它们仍被光栅化并投阴影贴图，但不进光追结构（代价：不出现在反射、GI、局部灯阴影里；`Vegetation` 用简化的光追代理补上这些，见 ADR 0031）。
- **每帧 `new Vector3(...)`**（NR-A001）和**每帧创建网格、几何、材质、贴图**（NR-A002）：前者造成 GC 卡顿，后者泄漏 GPU 对象。在模块级建一次，每帧 `set`。
- **大量带阴影的点光/聚光灯**（NR-L001）：光追阴影没有数量上限（每像素至多 4 条射线，按贡献抽样，ADR 0028），代价随够得着像素的灯数缓慢增长（64 盏带阴影聚光灯比 8 盏多约 2 ms @720p）；无光追时局部灯没有阴影；很多小灯用 `LightCloud`（10 万盏能跑 60 fps）。
- **大贴图**（NR-X002/X005/X006）：glTF 和 `TextureLoader` 载入的图（不小于 256×256、边长是 4 的倍数）默认烘焙成 BC7/BC5/BC4，显存约为 RGBA8 的 1/4（nova.json `assets.compressTextures`，别设成 false）；一张 4096² 未压缩约 85 MB，压缩后约 21 MB。`bakeTexture`/`DataTexture` 的结果调 `compressTexture(tex)`；仍然太大就缩到 2048（`nova cook <项目> scale=0.5`），遮罩和粗糙度用单通道。见 [assets-gltf-procedural-ai.md](assets-gltf-procedural-ai.md)。
- **4K 的显式性能折衷**（NR-X001/X003）：4K 是 1080p 的 4 倍像素。用户若接受较低内部渲染分辨率，可显式选定超分器和质量档；禁止用 `upscaler: "auto"` 的硬件差异结果参与固定质量对照。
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
4. **FLIP 对比**：固定机位可把当前路径追踪收敛结果用作同引擎回归基准，不能用它单独证明物理正确或照片级：`nova run <项目> mode=reference spp=256 frames=2 autoshot=2` 得 `.nova/shots/` 里的图，再用 `build/dev/bin/nova_flip.exe <真值.png> <实时.png> [热图.png]` 比较（输出 JSON 的 `mean`；经验：混合模式对参考约 0.05 到 0.1）。回归用黄金图：`nova.json` 写 `"golden": { "frame": 60, "flip_max": 0.03 }`，确认画面好看后 `nova test <项目> --golden --update-golden`，之后 `nova test <项目> --golden` 失败时看 `.nova/golden/diff.png`（见 [screenshots-goldens-and-flip.md](screenshots-goldens-and-flip.md)）。
5. **HDR 输出和色调映射**：默认色调映射是 ACES 2.0（高饱和高亮不偏色、高光不过早削平，依据见 ADR 0034），不用调。要 HDR：`nova.json` 的 `render` 写 `"hdr": "on"`（scRGB）或 `"pq"`（HDR10），纸白 `"paperWhiteNits": 203`、峰值 `"peakNits": "auto"`（显示器报告的值，没有就 1000）；曝光不用为 HDR 重调。用 `nova run <项目> hdr=pq headless=1 autoshot=30` 得 `.nova/shots/f0030.pq.png`（16 位 PQ PNG）；颜色和亮度的数值验证见 `python tools/nova_tools/tonemap_suite.py --hdr`，真实 HDR 显示器上的观感要人眼看（本机没有验证）。
6. **打包前**：`nova review <项目> --strict` 无 error/warn，`nova test <项目>`，`nova package <项目> --verify`（`package.record` 要列出游戏的模式/画质组合，见 [package-and-release.md](package-and-release.md)）。

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| 无头截图比窗口里软 | 旧配置 `upscaler=auto` 会因运行环境选择不同超分器；不同档位的缩放比例可能不同 | 固定画面对比使用 `upscaler=taa`（原生比例），或在所有对照运行中显式指定同一超分器与质量 |
| 日志/启动出现 `NV-RENDER-0001` | 请求了 hybrid/pt/reference，但设备没有 DXR 1.1 | 这是明确的能力缺口；Nova 不会再悄悄回退到 raster。选择受支持模式必须是用户/项目显式决定，并在报告中记录 |
| 画面一侧全黑 | 太阳在物体背面，投影面没有间接光填充 | 调 `atmosphere.setSunElevation(仰角, 方位)`；相机朝 -Z 时方位用 180 附近 |
| 地平线有一条硬线 | 地面平面的边缘和下半天空颜色不一致 | `atmosphere.groundAlbedo` 调到接近地面颜色，或把地面做大 |
| `applyQuality` 之后某设置又变了 | 预设会覆盖 AO/GI/SSR/阴影设置，但不决定模式或 FPS 预算 | 在 `applyQuality` 之后再改；最后一次显式赋值生效 |
| 设置 `render.mode` 为 `auto` 后是 raster | `auto` 不再按档位或硬件选择模式；raster 是稳定默认值 | 要求 hybrid/pt/reference 时显式设置 `mode=`；不支持会报错 |

## 相关文档

- [new-project-and-iterate.md](new-project-and-iterate.md)、[performance-and-vram.md](performance-and-vram.md)、[render-modes-and-denoisers.md](render-modes-and-denoisers.md)、[upscaling-framegen-reflex.md](upscaling-framegen-reflex.md)、[screenshots-goldens-and-flip.md](screenshots-goldens-and-flip.md)
- `docs/architecture/{render,post,atmosphere}.md`、`docs/decisions/0008-p5-upscaling.md`（升采样器与动态分辨率）、`0017-p14-packaging.md`（画质预设）、`0022-best-by-default-and-review.md`（本清单的默认值为什么这样选、`nova review` 的设计）
- 示例：`examples/46-quality`（四档预设）、`examples/26-atmosphere`、`examples/25-post-effects`；模板 `templates/3d/src/main.ts`
