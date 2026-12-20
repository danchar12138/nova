# 环境与特效（P12）

代码在 `lib/nova/fx/`，着色器在 `lib/shaders/nova/`。除地形、植被、破坏（场景对象，进入光栅和光追）外，所有效果都是 `renderer.effects` 里的 `PostEffect`（见 [post.md](post.md)）：在渲染分辨率的 HDR 场景颜色上叠加辐射、乘以透射率，用线性深度做遮挡，在升采样/AA 之前运行。`PostContext` 为此多了 `env`（`EnvData`，天空环境）。

## 模块

| 模块 | 文件 | 说明 |
|---|---|---|
| 粒子 | `fx/particles.ts`、`particledata.slang`、`particle_emit/update/render.slang` | `ParticleSystem`：环形池（容量任意，百万级实测），每帧：更新（积分、力、阻力、湍流、风、地面/球/深度碰撞）→ 发射 → 原子累加到 `uint` 累加缓冲（带软深度测试，`streak` 拉成线）→ 解析（`color·exp(−T) + 辐射·(1−T)/深度`）。三个阶段各是一个 Slang 入口，共用 `particledata.slang` 里的参数块和 `Particle`（48 字节）。选项 `shaders: { emit, update, render }` 用项目 `shaders/` 里的文件替换任意阶段，`user: [4 个 float4]` 给自定义阶段传参。`readback()` 回读池（每槽 12 个 float）。**大粒子**（半径超过 12 像素、`maxRadius > 12` 且不是 `streak`）由入口 `splatBig` 画：每个粒子槽一个 64 线程的组一起扫它的屏幕范围（并按屏幕裁剪），小粒子仍是一个线程一个粒子的 `main`；整数累加与顺序无关，所以两条路径的结果逐位相同。以前一个线程独自扫完整个范围，400 个半径 400 像素的粒子要 118 ms，现在 3.6 ms（`lit` 与否没有差别：光照每个粒子只算一次，开销来自覆盖的像素数）。替换了 `shaders.render` 的系统不用 `splatBig`。 **运动矢量**：每个粒子把"上一帧的位置"（这一帧的速度退一步，经 `prevViewProj` 投影）累加进 `motionAccum`（每像素 3 个 int：按光学深度加权的运动 x、y 和权重，`particlesplat.slang`），解析时按"粒子占像素的份额"（`max(1 − exp(−T)，粒子光亮占总亮度的比例)`）把像素的运动矢量 `ctx.motion` 向粒子的运动混合——快速粒子（火花、雨）不再带着背景的运动矢量，DLSS/FSR/TAA 的历史跟着粒子走，不拖影。自定义的 `shaders.render` 阶段不写 `motionAccum` 就保持原样（权重为 0 不改运动矢量）。**网格粒子**：选项 `mesh: "cube" \| "icosphere" \| "shard" \| BufferGeometry`（≤ 512 个三角形，单位半径）让每个粒子变成实心小网格，发射/力/碰撞和精灵粒子完全一样（`particle_mesh.slang`：每个粒子槽一个 64 线程的组、每线程若干三角形的软件光栅；`depthPass` 用 `InterlockedMax` 写每像素最近的 1/视深度键，`shadePass` 让赢得键的表面写颜色和自己的运动矢量，`resolve` 覆盖到场景色；不透明，对场景深度测试，`lit` 默认开：太阳 + 天空 + 环境光的漫反射，没有阴影；`lit: false` 时颜色是辐射量；朝向是每个粒子自己的随机轴 × `spin`，所以没有状态，上一帧的朝向可以直接算）。 |
| 拖尾 | `fx/trails.ts`、`particlesplat.slang`、`trail_render.slang` | `RibbonTrails`（一个 `PostEffect`，同一外观的多条带）和 `RibbonTrail`（一条带：`setPosition(x, y, z)` 每帧调用，或 `target` + `offset` 跟随对象，`restart()` 断开，`release()`）。点保存在 CPU（头部点每帧加、移动超过 `minDistance` 才提交一个点，超过 `lifetime` 或 `maxPoints` 丢弃），GPU 每个线段一个 64 线程的组：线段两端投影到屏幕，像素到线段的距离除以插值半宽得到横向轮廓（`edgeSoftness`），相邻线段的分界面是过接头、垂直于平均切线的平面，所以不重叠不留缝（加性混合下重叠会在每个接头处出现亮珠）；宽度和颜色从头到尾（`width`、`colorStart` → `colorEnd`，按点的年龄/`lifetime`）渐变。`blend: "additive"`（只加光，几乎不加光学深度）或 `"alpha"`（也遮挡背后的东西）。和粒子共用同一个累加缓冲与解析（对场景深度做软淡出，写运动矢量），所以和粒子一样不拖影。头部是平头；两点式（剑身两边各一个点）的带状拖尾没有做。 |
| 体积云 | `fx/clouds.ts`、`cloud_noise.slang`、`cloudcommon.slang`、`clouds.slang`、`cloud_reference.slang` | 云层（默认 1500–4200 m）：128³ 形状噪声 + 32³ 细节噪声 + 256² 天气图（首次使用时生成），射线步进（40 步）、按距离淡出。**光照（Q6，ADR 0027）**：太阳光学厚度沿光线分 `lightSteps`（6）段立方间距步进到云顶；多重散射 = `scatterOctaves`（6）个倍频叠加（每个倍频能量 ×`scatterEnergy`、消光 ×`scatterExtinction`、相函数偏心 ×`scatterPhase`，Wrenninge 2015）；天空光取自四个仰角带的 `envSpecular`（已含大气和云层以外的天空），按到云顶/云底的垂直光学厚度衰减，但至少保留 `skyFloor`（多重散射把光送进云芯）；地面弹射 `groundAlbedo × (太阳×cosθ/π + 天空)`；太阳附近的亮天空（光晕）`skyGlow` 当作第二个太阳散射；粉糖项 `powder`（默认 0，对参考反而更差）；双瓣 HG。**真值**：`reference = true` 换成蒙特卡洛体积路径追踪（delta/ratio tracking、太阳/天空/地面的下一事件估计、≤48 次散射，`cloud_reference.slang`），多帧累积；`bench/scenes/q-fog` 的 `clouds` 视图。 |
| 天气 | `fx/weather.ts`、`weatherfx.slang` | `Weather(renderer, { atmosphere, sun, … })`：`setWeather / transitionTo(name, seconds) / update(dt, camera)`；预设 clear、partly、overcast、rain、storm、snow、fog。驱动昼夜（太阳时刻、纬度、浑浊度、日照强度）、云、雾、雨/溅水/雪粒子、`renderer.surfaceWeather`（湿润、积雪、雨量，带速率）、曝光（`suggestedExposure × 日照^-0.75`）。表面效果在 `surface.slang`（光栅/混合）和 `rtscene.slang`（光追命中）里调用 `applyWeather`：积雪（朝上的面）、湿润变暗 + 粗糙度下降、水坑（法线压平）。 |
| 海洋 | `fx/ocean.ts`、`ocean_fft.slang`、`ocean_render.slang` | 256² Tessendorf FFT（h0、频谱演化、行/列 IFFT、泡沫累积），两级 patch（默认 260 m / 37 m）；渲染见 ADR 0015 第 8 条。 |
| 地形 | `fx/terrain.ts` | `TerrainHeight`（4 m 高度图一次算出 + 细节噪声）、`Terrain`（四叉树分块，`update(camera)`，`stats`，`ready`）；`terrainColor` 是反照率规则。 |
| 植被 | `fx/vegetation.ts` | 项目提供 `VegetationSpecies` 的几何、材质和规则。`Vegetation({ terrain, species, plants })`：按瓦片确定性摆放（缓存）加手放的 `plants`，`terrain` 可以是任何有大小、高度、法线的地面（`VegetationGround`），近/远两级 LOD 的 `InstancedMesh`，最近的实例用矩阵剪切做风摆；`update(camera, time)`，`prewarm(camera)` 一次摆完。每帧最多重新摆放一个物种。光追代理见 render.md「植被光追代理」（ADR 0031）。 |
| 气体 | `fx/gas.ts`、`gas_sim.slang`、`gas_render.slang` | `GasSimulation`（稠密 3D 网格，Stam 稳定流体 + 燃烧）+ 盒内射线步进（火按温度发光，烟被太阳与天空照亮）。 |
| 破坏 | `fx/destruction.ts` | `voronoiFracture`、`Destructible`（`shatter`、`breakSpeed`；碎块的形状和 `shatter` 时的自旋都来自 `seed`（默认 1）的确定性随机数，不用 `Math.random`，回放和 `nova sim` 可复现）。 |

## 自有体数据与模拟（v3.16.1）

`GasSimulation` 接受立方体边长 `size`（米），`resolution` 为每边 16..160 的整数，默认 96。超界、非整数和非有限请求明确报 `NV-GPU-0007`，不会取整或暗改网格。`loadDensity` 接收 x 最快的 Float32Array，长度为格数的三次方，密度非负且可用有限 half 表示。替换密度时热量和燃料归零，已有速度场保留。置 `timeScale = 0` 可静止显示，仅上传时不创建求解网格。恢复后会按耗散、速度和边界条件演化。无体数据且静止时不采样未初始化纹理。`dispose()` 后再次使用从空状态开始，保留发射器定义。

```ts
import { GasSimulation } from "nova";
const gas = new GasSimulation({ size: 2, resolution: 32 });
gas.timeScale = 0;
gas.loadDensity(new Float32Array(32 ** 3).fill(0.25));
renderer.effects.add(gas);
```

这是可玩模式的体积效果，不是 `reference` 异质介质。上传语义见 [ADR 0129](../decisions/0129-half-and-volume-upload.md)。v3.20.1 同时支持透视和正交机位，后者按偏心投影的近裁面起算，气体到不透明接收面截止；正交着色器需单独录制。每段在消光不变假设下积分散射与发光，累积光学厚度而非连乘近 1 透过率；没有固定透过率下限。火色是经验函数而非光谱测温。发射器缓冲随源表增长，体素数乘活动源数影响成本；未实现稀疏调度。见 [ADR 0136](../decisions/0136-gas-ray-integration.md)。

## 性能经验（B7 与百万粒子）

- **游戏线程 80 ms 的来源是 TLAS 重建**：约 4 万个植被实例随相机移动变化（每次重新摆放实例数就变），`SceneAccel.update` 每帧都把全部实例递给原生层整个重建。修复是 `Mesh.traced = false`（绘制用的植被网格一直如此）：这些网格不进 TLAS。Q3 之后光线通过**限量的简化代理**看到植物（`rayBudget`、`rayDistance`），TLAS 多几千个实例而不是几万个（ADR 0031）。
- **未追踪不等于没有阴影**：`traced = false` 的实例仍投太阳阴影——光追太阳阴影开着时，只把这些实例画进 CSM 作为补充（阴影遍多约 0.3 ms，resolve 多约 0.15 ms，B7 合计约 +0.4 ms），resolve 把光追射线和阴影图相乘（见 render.md 的“阴影”）。没有未追踪的投射体时不画。
- **地形分块的开销是尖峰**：相机以 40 m/s 移动，每帧有几个新块要建、要着色。着色按时间预算（`textureBudgetMs`，第一块之后 1.5 ms）和上限（`texturesPerFrame`）摊开，远处的块纹理更小（level 0 为 128²，level ≤ 2 为 64²，更远 32²）。
- **植被每帧最多重新摆放一个物种**：每次摆放都改变实例数，渲染器要重新打包整个布局。
- 粒子百万级的 GPU 开销只有约 1 ms（`effects`），因为一个粒子就是一次原子加法；瓶颈是发射/更新的带宽。

## 与引擎其它部分的接口

- `FrameData.weather`（`float4`：湿润、积雪、雨量）；`FRAME_DATA_FLOATS` = 124；`EnvData.weather` 把前两项打包给光线命中处使用。
- `Mesh.traced`（新）：false 时只栅格化、不进加速结构；它仍然投太阳阴影（补充阴影图），不出现在局部灯阴影、反射、GI 里（植被另有 `rayProxy` 代理，ADR 0031）。`Mesh.rayProxy`、`Mesh.shadowFromProxy`（Q3）：代理标记（参考追踪器不追代理）和"太阳阴影由代理给出"。
- `ParticleSystem.shaderFiles`：三个阶段当前使用的 Slang 文件（内置的以 `nova/` 开头）。`ParticleParams` 新增 `motionAccum`、`motion`、`mesh` 三个句柄，`ParticleSettings` 新增 `meshInfo`（共 100 个 float）；自定义阶段不用它们也能继续工作。

## 示例

37 粒子（篝火、喷泉 + 深度碰撞、自定义更新的粒子群、自定义发射/渲染的圆环）、38 天气（晴→雨→雪）、39 海洋（漂移后潜入水下）、40 地形 + 植被 + 海 + 云的飞行、41 烟火与爆炸、42 破坏、47 拖尾与网格粒子（剑的拖尾、弹道的加性带与烟带、碎石/碎块/火星网格粒子）。基准：`bench/scenes/b7-world`、`bench/scenes/p12-particles`。
