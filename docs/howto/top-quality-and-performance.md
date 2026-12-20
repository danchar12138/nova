# 最高画质与可选性能检查

当前目标与范围见 [唯一计划](../roadmap-look.md)。下文是按需采用的渲染与性能方法，未在项目明确约定的题材、机位或 FPS 不构成交付要求。默认从开放 v2 简报与最小可运行版本开始。

## 质量目标优先级

Nova 不以捆绑扫描资产库换取开箱内容。它通过简报、领域方法、程序化语法、资产检查和可选的用户自有资源导入来引导 AI 做出可信内容，保持引擎核心轻量。`low`/`medium`/`high`/`ultra` 是跨电脑固定的参数档位：硬件检测不改变档位，帧预算不驱动自动降分辨率，渲染路径不因不支持而静默回退。帧率偏好与质量档分开选择；性能照常测量并披露，但不作为自动降质许可。详见 [ADR 0044](../decisions/0044-quality-ceiling-and-lightweight-content.md) 和[唯一计划](../roadmap-look.md)。

`applyQuality(..., "auto")` 只采用命令行或项目中明确配置的档位；没有配置时固定为 `high`，不读取显卡能力来降档。可显式选择 `raster + TAA + high`，用于跨设备可复现的起点。要比较其他渲染路径，必须显式选择相同的模式、分辨率、抗锯齿/超分和内容条件；设备不支持指定路径时报告失败，不得换成另一种路径继续冒充同一配置。`high` 和 `ultra` 的光追设置要求 DXR 1.1；不支持时可由用户明确选择较低档，不能自动选择。

## 目标

空项目没有预设画面。AI 应按需求构建可信内容并验证画面；硬件能力差异需报告，不能自动降档或静默换用较低质量路径。当前实现对应代码（`lib/nova/quality.ts`、`lib/nova/render/renderer.ts`、`engine/app/src/upscaling.cpp`、`tools/nova_tools/cmd_review.py`）。

## 前置

- 引擎已构建（`build/dev/bin/nova.exe`）。命令里的 `nova` 是仓库根的 `nova.cmd`。
- `nova new <目录>` 创建空白入口。先按用户目标选择渲染路径和表现手段。

## 步骤：七件事

1. **固定渲染比较条件。** 以下是可复现的显式配置举例，项目自行选择：

   ```json
   "render": { "mode": "raster", "upscaler": "taa", "quality": "quality", "preset": "high" }
   ```

   - `upscaler: "auto"` 或省略时均为原生 TAA。`denoiser: "auto"` 固定 NRD。需要其他后端时显式选择，例如窗口下 `upscaler=dlss denoiser=rr`，条件不足明确报错（ADR 0097）。
   - 只有显式使用 DLSS/FSR 才按 `quality` 设置比例。`quality` 档约 67% 边长，`dlaa` 原生比例。固定比较还要记录实际渲染宽高，不把参数名当成分辨率实测。
   - 项目可以明确选 `mode: "raster"` 和 `upscaler: "taa"`，避免硬件自动选择不同路径。使用 `hybrid`、`pt` 或其他超分器时应显式配置；设备不支持显式请求的模式会报错，不退回 raster。
   - `bench.gpu_ms_p95` 是项目在 `nova bench` 中声明的项目级预算（超了退出码 3），不是全引擎的通用 FPS 契约；最高画质上限测试应单独记录，不为过线静默降质。
   - 二维和纯模拟项目可不创建三维渲染器。
2. **可选的固定参数组。** 需要时在创建方向光后应用，也可自行设置全部参数：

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
3. **按需求验证光源和相机。** 先判断场景需要哪些光源、环境、介质与曝光，再检查画面中明暗、轮廓和反射是否符合设计。没有内置天空、太阳或阴影不等于没有照明。项目也可以使用自发光、自定义着色和烘焙结果。只在需要时组合后效。
4. **检查材质实际执行路径。** 用 `renderer.inspectMaterials(scene)` 查询已知限制，参照 [材质支持观察](material-support.md)。外部来源、程序生成、真实尺度与采样策略由项目决定。内置材质的默认值不定义真实感标准。
5. **核对几何与可见性。** 大量相同几何可用 `InstancedMesh`。测量加速结构更新成本；删除射线可见性会影响反射、阴影和间接光，不能当作同画质优化。
6. **随机数用 `import { random } from "nova"`（`random.next()`、`random.range(a, b)`、`random.int(a, b)`），不用 `Math.random`。** 回放、`nova sim`、黄金图和 `state.hash` 都依赖它。
7. **分开核实运行错误、可复现性和创作质量。** `nova review` 提供线索，不代替需求核对、真实操作和独立评审。

## 按目标选模式

| 目标 | 选择 | 设置 |
|---|---|---|
| 可重复的默认运行 | `raster` + 原生 TAA；档位固定为 `high` | 项目可显式配置并调用 `applyQuality` |
| 明确选择较轻的效果组合 | `raster` + 指定档位 | `mode=raster preset=medium`；不会因显卡自动选择 |
| 展示、宣传截图、过场 | `pt`（路径追踪，静止 48 帧后累积收敛） | `mode=pt`；相机一动回到降噪图像 |
| 同引擎图像回归（非独立真值） | `reference` | `nova run <项目> mode=reference spp=256 frames=2 autoshot=2`（必须带 `frames`/`autoshot`） |

验证天空或空气透视时，把与游戏相同的 `Atmosphere` 赋给 `renderer.atmosphere` 并保持 `lightScene=true`：`reference` 将追踪球壳与层外太阳，不使用实时天空贴图或空气透视后效。雾场另设 `renderer.reference.fog = renderer.fog`（可运行示例：`examples/27-fog`）。从 v2.2.0 起，reference 默认不截断样本亮度。定量测量可用 `await renderer.reference.readRadiance()` 读取曝光前的 float32 RGB，保留超过半浮点范围的数值并检查失效样本。`sceneColor` 含曝光且为半浮点，测量报告需要说明处理阶段。离线序列可保存 HDR 并恢复已完成帧，见 [场景线性测量与离线输出](reference-radiance-and-cinema.md)。

hybrid 与 raster 的差别：hybrid 有光追的一次漫反射反弹、光泽反射和软阴影，由 NRD 或 DLSS-RR 降噪，并支持 `LightCloud` 与自发光面板（ReSTIR）；raster 的光追阴影/反射需由档位和设备能力分别启用，间接光来自探针（DDGI）。历史测量：本机（RTX 5070 Ti Laptop）的 `3d` 模板 1080p 无头 raster GPU p50 5.2 ms、hybrid 4.7 ms；模式和硬件不同，数字不能视为普遍预算。详见 [render-modes-and-denoisers.md](render-modes-and-denoisers.md)。

### 将项目自己的体密度交给两条路径

```ts
import { FogDensityGrid, FogVolume } from "nova";

// density01 为项目提供的 Float32Array，大小 nx * ny * nz，X 最快、然后 Y、Z。
const volume = renderer.fog.add(new FogVolume({
    size: extentMetres, position: centerMetres, edge: 0,
    density: peakExtinctionPerMetre, color: scatteringAlbedo,
    grid: new FogDensityGrid([nx, ny, nz], density01),
}));
renderer.fog.enabled = true;
renderer.fog.density = 0; // 单独观察局部体时关闭全局高度雾
renderer.reference.fog = renderer.fog;
```

每项是 `[0,1]` 的相对消光，不是亮度、透明度或单位长度透过率。实际消光系数是 `density × 三线性取样 × 边缘权重`，单位 1/m；`color` 为线性散射反照率，纯吸收用 `[0,0,0]`。采样点在体素中心，边界夹紧，盒子和椭球沿各自局部轴取样。构造时复制数据，不会跟随数组修改；替换 `volume.grid` 提交新快照，设为 `null` 恢复无网格的原轮廓。多个体可共用一个对象。关闭体用 `enabled=false`，全零格和无格不是同一种状态。

`renderer.fog.reference` 仍是游戏路径的逐像素积分调试，不是 `renderer.mode="reference"` 的路径追踪。后者显式共享雾场，独立计算阴影、反射和散射的飞行距离。`GasSimulation` 的温度、燃料和运动不会自动传入。可选独立验证（本机已装 Mitsuba 3.9 CUDA 时）：`python tools/verify_reference_grid.py --output build/grid-check.json`，输出用新文件。覆盖范围见 [ADR 0133](../decisions/0133-density-grid-and-view-history.md)。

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
- **经常变化的实例集**（NR-P010）：检查 `renderer.accelStats` 的 TLAS 重建与更新。先测实例布局、生命周期及批量提交。若项目另选代理几何，需记录相应反射与遮挡差异。
- **每帧 `new Vector3(...)`**（NR-A001）和**每帧创建网格、几何、材质、贴图**（NR-A002）：前者造成 GC 卡顿，后者泄漏 GPU 对象。在模块级建一次，每帧 `set`。
- **大量带阴影的点光/聚光灯**（NR-L001）：光追阴影没有数量上限（每像素至多 4 条射线，按贡献抽样，ADR 0028），代价随够得着像素的灯数缓慢增长（64 盏带阴影聚光灯比 8 盏多约 2 ms @720p）；无光追时局部灯没有阴影；很多小灯用 `LightCloud`（10 万盏能跑 60 fps）。
- **大贴图**（NR-X002/X005/X006）：glTF 和 `TextureLoader` 载入的图（不小于 256×256、边长是 4 的倍数）默认烘焙成 BC7/BC5/BC4，显存约为 RGBA8 的 1/4（nova.json `assets.compressTextures`，别设成 false）；一张 4096² 未压缩约 85 MB，压缩后约 21 MB。`bakeTexture`/`DataTexture` 的结果调 `compressTexture(tex)`；仍然太大就缩到 2048（`nova cook <项目> scale=0.5`），遮罩和粗糙度用单通道。见 [assets-gltf-procedural-ai.md](assets-gltf-procedural-ai.md)。
- **4K 的显式性能折衷**（NR-X001/X003）：4K 是 1080p 的 4 倍像素。用户若接受较低内部渲染分辨率，可显式选定超分器和质量档；禁止用旧版 `upscaler: "auto"` 的硬件差异结果参与固定质量对照。
- 其他排查：`nova ctl graph` 看每个 pass 的 `gpu_ms`；`nova bench <项目>` 看 `game_ms`、`cpu_ms`、`gpu_ms`、`passes_gpu_ms`、`frame_ms.max`（详见 [performance-and-vram.md](performance-and-vram.md)）。

## 评审工具：`nova review`

```
nova review <项目> [frames=120] [--strict] [--no-run] [key=value...]
```

`metrics.declared_render` 只列 `nova.json` 声明；`metrics.renderer` 是可观察到的首个渲染器快照，包括模式、超分器、降噪策略、渲染/输出尺寸和帧预算。命令行或项目可以覆盖配置，快照不能证明所有帧或其他渲染器。`nova bench` 的 `engine_upscaling` 是宿主配置，并非每个项目着色器的执行证明。

控制台进程在连接前退出时保留错误，不等待过期管道。`metrics.engine_failure` 记录失败，`ran=false`，不能作为性能样本。运行失败退出 1、环境不足退出 4；完成评审后默认退出 0，`--strict` 遇到 error 或 warn 才退出 3。`--no-run` 仅静态检查。窗口实测用 `nova bench <项目> windowed=1`。

- 运行错误与验证错误应定位根因。`NR-P001` 只针对项目显式声明的预算，不为最高档强加 FPS。
- 未调用 `applyQuality`、没有采用特定模式或未设帧预算不构成缺陷。光源、天空、阴影与内置效果的存在性只作观察（NR-V001–V004、NR-Q020 等），不能排除项目替代实现。
- 其他成本与风险报告需结合实际使用检查。工具不会根据性能建议自动换档或修改内容。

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
| `render.mode` 设为 `auto` 被拒绝 | 未指定时默认 raster；模式不接受 `auto` | 显式选择 raster、hybrid、pt 或 reference |

## 相关文档

- [new-project-and-iterate.md](new-project-and-iterate.md)、[performance-and-vram.md](performance-and-vram.md)、[render-modes-and-denoisers.md](render-modes-and-denoisers.md)、[upscaling-framegen-reflex.md](upscaling-framegen-reflex.md)、[screenshots-goldens-and-flip.md](screenshots-goldens-and-flip.md)
- `docs/architecture/{render,post,atmosphere}.md`、`docs/decisions/0008-p5-upscaling.md`（升采样器与动态分辨率）、`0017-p14-packaging.md`（画质预设）、`0022-best-by-default-and-review.md`（本清单的默认值为什么这样选、`nova review` 的设计）
- 示例：`examples/46-quality`（四档预设）、`examples/26-atmosphere`、`examples/25-post-effects`

## 检查焦散请求和雾场历史（v3.19.1）

```ts
// 在项目自己的透视相机和有可追踪物体的场景中运行。
renderer.mode = "raster";
renderer.fog.enabled = renderer.fog.reference = true;
renderer.render(scene, camera);
console.log(renderer.fog.referenceFrames); // 最近一次逐像素步进的累计帧，切换机位后从 1 开始
renderer.mode = "reference";
renderer.render(scene, camera);
console.log(renderer.caustics.stats, renderer.reference.samples);
```

`fog.reference` 是游戏后效，不会自动给离线 `reference.fog` 绑定介质。`caustics.stats.photons` 是上帧发射量，不是落点、有效样本或画质分。有投射体和光源时才验证活动预算：`photons`、`referencePhotons` 为 1…4294901760 的整数；容量为 1024…2²⁶ 的整数并向上取二次幂；`maxSteps` 为 1…32；格边和 LOD 距离为正有限 float32 米数；`history` 和 `referenceBurst` 为正 uint32，`staleFrames` 为非负 uint32，单帧总光子数须能用 JS 安全整数表示。非法请求报 `NV-RENDER-0001`，不再替项目取整或钳位。可表达不保证设备能分配、在时限内执行或定点累加不溢出。改变估计器后重新采样，不要把旧图当作新设置的成本或效果。

## 可玩烟火的投影与积分（v3.20.1）

`GasSimulation` 不再略过正交镜头。切换投影前后均可复用同一个效果对象和密度场。若项目两种镜头都会使用，打包时让录制运行分别经过两者；正交是 `NOVA_GAS_ORTHOGRAPHIC` 编译期变体。`steps` 仍由项目决定，只影响非均匀场的空间采样，不因光线已经穿过浓烟而主动降步。`extinction`、`fireExtinction`（1/m）、`fuelOpacity`、`shadowScale` 需为非负、有限的 float32 数值。零消光不等于关闭自发光；关闭热源发光时注意 `fireBrightness` 和原有随火焰不透明度附加的发光项。发射源不再限于 8 个，优先按项目实际活动范围控制开销。

## 局部雾挡光与薄层（v3.21）

`renderer.fog.lightExtinction` 默认开启。项目可显式设置 `renderer.fog.lightSteps = 16`；它只控制可玩路径每个软边或网格交段的中点数，不是整条光线的步数，也不同于逐像素诊断沿视线的 `referenceSteps`。比较高频场时单独增加入射步数、视线分辨率，区分两类误差；过低步数可能完全错过薄带。直接关掉入射消光会同时去掉高度雾和局部体积对光源的衰减，不是无损优化。发行录制需经过项目实际启用的体积、网格和消光组合。无自动调档。

仅做单次散射数值复核时，在仓库根目录、具备可选 Mitsuba 3.9 CUDA 环境的终端执行 `python tools/verify_incident_fog.py --output build/incident-check.json`（使用新输出路径）。脚本先实跑 Nova，再用外部求解器与解析结果对照线性均值。独立环境不进入项目包；这不是作品盲评。

## 游戏雾的镜头、空场景与预算（v3.22）

镜头投影由 `Renderer` 传入。使用 `OrthographicCamera` 时无需另外放置辅助模型；切换投影时要分别录制着色器。只画天空时，请保留 `fog.coverSky = true`，并注意此时项目自己的 `renderer.effects` 也会执行。`fog.reference = true` 仍为单次散射逐像素诊断，空场景不会改用体素。`fog.referenceFrames` 可以核对静止机位累积与机位切换。透视游戏如明确不用光线查询，可设置：

```ts
const fog = renderer.fog;
fog.enabled = true;
fog.reference = fog.rayTracedSun = fog.localShadows = false;
fog.resolution = [160, 90, 64]; // 三个整数，各为 1..2048，需足够显存
```

这只取消该效果的射线请求，其他功能要单独配置。未取消的光线查询需要设备支持。`near` 和 `far`（米）要求 0 < near < far，不再改成至少两倍距离。`localShadowRays`、`referenceSteps`、`lightSteps` 均要求 1..8388608 的整数，数值上限不保证资源或运行时间。前者是体素局部投影灯的采样上限，超过 16 不再暗中改为 16。
