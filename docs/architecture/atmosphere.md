# atmosphere：物理大气、天空与体积雾（lib/nova/render/atmosphere.ts、fog.ts）

`renderer.atmosphere = new Atmosphere()` 打开物理天空（Hillaire 2020），`renderer.fog.enabled = true` 打开体积雾。两者都只用公共 API：天空在渲染图里是一个 `sky` pass，空气透视和雾是 `renderer.effects` 里的两个 `PostEffect`（`aerial-perspective`、`fog`，顺序固定：空气透视在前，雾在后）。着色器在 `lib/shaders/nova/`：`atmosphere`（共享代码）、`atmo_lut`、`atmo_sky`、`atmo_aerial`、`atmo_apply`、`atmo_env`、`fogdata`、`fog_inject`、`fog_integrate`、`fog_apply`。示例：`examples/26-atmosphere`（昼夜循环）、`examples/27-fog`（光柱）。

## 大气管线

| 步骤 | 内容 | 何时重算 |
|---|---|---|
| 透射率 LUT 256×64 | 高度、天顶角余弦 → 到大气顶的透射率（瑞利 + 米氏 + 臭氧） | 大气参数变化 |
| 多重散射 LUT 32×32 | 太阳天顶角、高度 → 各向同性多重散射亮度（64 个方向，Hillaire 5.5 节） | 大气参数变化 |
| 天空视图 LUT 192×108 | 相对太阳的方位、纬度 → 天空亮度（单次散射 + 多重散射 + 地面反照） | 每帧（相机高度、太阳方向） |
| 空气透视体 32³ | 屏幕截锥内的 (inscatter RGB, 透射率 RGB)，切片距离按 `d = max * ((k + 0.5) / 32)^2` | 每帧 |
| `sky` pass | depth == 0 的像素：天空视图 LUT + 太阳盘 + 月亮 + 星空；在 resolve 之后、forward 之前，所以透明物体混合在天空上 | 每帧 |
| 空气透视 | 不透明物体 `color * T + inscatter`（用线性深度），不处理透明物体 | 每帧 |
| 环境贴图 | 256×128 等距柱状天空（不含太阳盘，太阳由方向光负责）经 `EnvironmentCache.acquireGenerated` 进入现有 IBL（8 级镜面 + 辐照度），`scene.environment` 被替换 | 太阳移动超过 `environmentUpdateAngle`（默认 0.1°）、参数变化、相机高度跨过 100 米档 |

太阳光：`atmosphere.sunColor(高度)` 是直射阳光的照度（大气顶照度乘透射率，日落时变橙并在太阳盘落下的半度内渐隐），`atmosphere.applyTo(light)` 设置方向光的位置、颜色（归一化色调）和强度；`atmosphere.sun = light` 让渲染器每帧自动做。`atmosphere.suggestedExposure()` 给出随太阳高度平滑变化的曝光倍数（正午为 1），没有自动曝光的适应延迟，昼夜序列因此可复现。

## 参数与单位

- 太阳：`sunDirection`（指向太阳的单位向量）、`setTimeOfDay(小时, {latitude, dayOfYear, northAngle})`、`setSunElevation(仰角°, 方位角°)`；东 = +X，北 = −Z，上 = +Y。`sunIntensity` 是大气顶的照度，场景单位（默认 4.5，正午地面约 3.6，与 `createSkyTexture` 配 3 勒克斯的方向光时亮度相近）。
- 大气：`planetRadius`（km，6360）、`atmosphereHeight`（km，100）、`rayleigh`（倍数）、`turbidity`（米氏密度倍数，1 = 晴朗）、`mieAnisotropy`（0.8）、`ozone`、`rayleighScaleHeight` / `mieScaleHeight`（km）、`multipleScattering`、`groundAlbedo`、`groundHeight`（世界 y = 0 的海拔，米）。
- 空气透视：`aerialPerspective`、`aerialScale`（距离夸张倍数；物理值 1 时几百米的场景几乎看不到，几公里外的山才明显）、`aerialDistance`（最后一个切片，km，默认 64，更远处沿用最后一个切片）。
- 夜晚：`nightSky`（夜空辉光 RGB）、`starBrightness`、`moonDirection` / `moonRadiance` / `moonAngularDiameter`（月亮只画圆盘，不照亮场景，需要月光请自己加方向光）。
- 辐射亮度单位与引擎一致：曝光前、漫反射白在照度 E 下为 E / π；天空和雾的亮度在 `sky` pass 和后处理里乘曝光倍数（自动曝光或 `toneMappingExposure`）。太阳盘在曝光后被限制在 `sunDiscLimit`（默认 3000），避免半精度溢出。

## 体积雾

froxel 体积 160×90×64（`resolution` 可改），深度按指数切片，从 `near`（0.3 m）到 `far`（160 m）。三步：

1. `fog_inject`：每个体素计算介质（全局指数高度雾 `density · exp(−heightFalloff · max(y − baseHeight, 0))`，加局部 `FogVolume`：盒或椭球，`density`、`color`、`edge` 软边，最多 64 个）和散射光：太阳（4 个旋转采样的 CSM 阴影，得到光柱）、天空环境光（环境贴图辐照度上下平均）、点光和聚光灯（`LightData`，无阴影），相函数是 Henyey-Greenstein（`anisotropy`）。采样点在体素内按 Halton 序列抖动，再与重投影的上一帧历史按 `temporalWeight`（默认 0.1）混合；相机或视场变化时历史自动作废。
2. `fog_integrate`：沿视线从近到远积分（Hillaire 2015 的解析积分），得到 (散射光, 透射率)。
3. `fog_apply`：用线性深度采样积分体，`color * T + L * 曝光`；天空像素用整个体积（`coverSky`）。

默认关闭（`enabled = false`），关闭时没有任何开销。

## 性能与限制

- 2560×1440、RTX 5070 Ti Laptop：大气（LUT、天空、空气透视、环境贴图重建）约 0.5 ms，雾约 0.2 ms，合计约 0.8 ms（测量方法：同一场景开关对比的 `gpu_ms_p50`，见验收报告）。
- 行星是以相机正下方为中心的球，大气只随高度变化，水平移动不改变天空（相机在几十公里的范围内移动是正确的）。
- 空气透视按深度缓冲应用，所以透明物体和 `SlangMaterial` 前向物体没有空气透视；雾同样不作用于它们。
- 云、体积云、闪电、月相和月光散射没有实现；星空是程序化的点，只在太阳低于地平线约 3° 以下时出现。
- 局部光在雾里没有阴影；太阳阴影只覆盖级联阴影距离（`sun.shadow.distance`），更远处没有光柱。
- 参考路径追踪模式（`mode=reference`）里天空来自 256×128 的环境贴图（没有太阳盘、星空和空气透视），雾和空气透视不运行。
- `Atmosphere` 改变光照靠重建环境贴图，DDGI 探针按自己的滞后（`gi.hysteresis`）跟随，快速的昼夜动画里间接光比天空滞后几十帧。
