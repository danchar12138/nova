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
| 空气透视 | 不透明物体 `color * T + inscatter`（用线性深度）；透明/折射物体见下面“前向物体的雾和空气透视” | 每帧 |
| 环境贴图 | 256×128 等距柱状天空（不含太阳盘，太阳由方向光负责）经 `EnvironmentCache.acquireGenerated` 进入现有 IBL（8 级镜面 + 辐照度），`scene.environment` 被替换 | 太阳移动超过 `environmentUpdateAngle`（默认 0.1°）、参数变化、相机高度跨过 100 米档 |

太阳光：`atmosphere.sunColor(高度)` 是直射阳光的照度（大气顶照度乘透射率，日落时变橙并在太阳盘落下的半度内渐隐），`atmosphere.applyTo(light)` 设置方向光的位置、颜色（归一化色调）和强度；`atmosphere.sun = light` 让渲染器每帧自动做。`atmosphere.suggestedExposure()` 给出随太阳高度平滑变化的曝光倍数（正午为 1），没有自动曝光的适应延迟，昼夜序列因此可复现。

## 月光（可选，默认关闭）

`atmosphere.moon = { intensity, color, phase }`（`MoonLightOptions`，三项都可省略）加上 `atmosphere.moonDirection`（月亮方向，自己给）和 `atmosphere.sun = light`（与太阳共用的那盏方向光）打开月光。**不新增灯**：渲染器只把第一盏方向光当作带级联阴影的主光，所以 `applyTo` 在夜里把这盏光转向月亮，换成月光的颜色和照度，月光因此有阴影、也走光追太阳阴影；白天仍是太阳。`moon = null`（默认）或没有 `moonDirection` 时行为与以前完全一致（现有示例的黄金图不变）。

- `moonColor()` 给出地面上的月光照度（线性 RGB，场景单位）：`intensity`（默认 0.03，满月、月亮在高处；物理上月光只有日光的约十万分之一，这里取便于曝光补偿的夜间数值，配合 `suggestedExposure()`）× 相位因子 × 夜晚渐变 × 地平渐变。`color` 只取色调（归一化），默认偏蓝 (0.75, 0.85, 1)。
- 相位因子：`phase` 是朔望周期的比例（0 = 新月，0.5 = 满月，1 = 回到新月），亮面比例 `k = (1 − cos 2π·phase) / 2` 同时乘在月光照度和月亮圆盘亮度上（圆盘最低保留 0.02）。简化模型：没有计算月相的形状，也不由日期推算月亮位置。
- 夜晚渐变：太阳仰角从 0° 降到 −6° 时月光平滑升到全值（太阳在地平线以上时为 0）；月亮仰角从 0° 升到 9° 时平滑升到全值（低处被大气削弱）。主光取太阳和月光中较亮的一个，所以日落时方向切换发生在两者照度都接近 0 的时刻。
- 天空光（环境贴图）不含月光散射；夜里的间接光仍由 `nightSky` 辉光提供。

## 参数与单位

- 太阳：`sunDirection`（指向太阳的单位向量）、`setTimeOfDay(小时, {latitude, dayOfYear, northAngle})`、`setSunElevation(仰角°, 方位角°)`；东 = +X，北 = −Z，上 = +Y。`sunIntensity` 是大气顶的照度，场景单位（默认 4.5，正午地面约 3.6，与 `createSkyTexture` 配 3 勒克斯的方向光时亮度相近）。
- 大气：`planetRadius`（km，6360）、`atmosphereHeight`（km，100）、`rayleigh`（倍数）、`turbidity`（米氏密度倍数，1 = 晴朗）、`mieAnisotropy`（0.8）、`ozone`、`rayleighScaleHeight` / `mieScaleHeight`（km）、`multipleScattering`、`groundAlbedo`、`groundHeight`（世界 y = 0 的海拔，米）。
- 空气透视：`aerialPerspective`、`aerialScale`（距离夸张倍数；物理值 1 时几百米的场景几乎看不到，几公里外的山才明显）、`aerialDistance`（最后一个切片，km，默认 64，更远处沿用最后一个切片）。
- 夜晚：`nightSky`（夜空辉光 RGB）、`starBrightness`、`moonDirection` / `moonRadiance` / `moonAngularDiameter`（只设这些时月亮只画圆盘，不照亮场景）。月光见下面“月光”。
- 辐射亮度单位与引擎一致：曝光前、漫反射白在照度 E 下为 E / π；天空和雾的亮度在 `sky` pass 和后处理里乘曝光倍数（自动曝光或 `toneMappingExposure`）。太阳盘在曝光后被限制在 `sunDiscLimit`（默认 3000），避免半精度溢出。

## 体积雾

froxel 体积 160×90×64（`resolution` 可改），深度按指数切片，从 `near`（0.3 m）到 `far`（160 m）。三步：

1. `fog_inject`：每个体素计算介质（全局指数高度雾 `density · exp(−heightFalloff · max(y − baseHeight, 0))`，加局部 `FogVolume`：盒或椭球，`density`、`color`、`edge` 软边，最多 64 个）和散射光：太阳（光追可见度：每个体素一条射线打向太阳盘上的随机点，**整个 `far` 距离都有光柱**，不受级联阴影距离限制；显式选用透视阴影图时用 4 个旋转采样的 CSM 阴影；带 `traced = false` 投射体的场景里两者相乘）、天空环境光（环境贴图辐照度上下平均）、点光和聚光灯（`LightData`，取体素所在的分簇灯光列表，与光照 pass 读同一份；`castShadow` 的灯每个体素向发光体随机点发一条射线，得到带半影的体积阴影；单体素每帧射线预算 `localShadowRays`，默认 4，超出时按各灯贡献占比抽样，无偏，时间滤波平均），相函数是 Henyey-Greenstein（`anisotropy`）。太阳和局部灯到散射点的入射段按高度雾与相交局部体积的总光学厚度衰减（`lightExtinction`）。采样点在体素内按 Halton 序列抖动，再与重投影的上一帧历史按 `temporalWeight`（默认 0.1）混合；体积分布、采样预算或视场变化时历史作废。
2. `fog_integrate`：沿视线从近到远积分（Hillaire 2015 的解析积分），得到 (散射光, 透射率)。
3. `fog_apply`：用线性深度采样积分体，`color * T + L * 曝光`；天空像素用整个体积（`coverSky`）。

默认关闭（`enabled = false`）。开启后 `rayTracedSun`、`localShadows` 默认要求光线查询，`fog.reference` 也需要；设备不足报错。透视项目如明确使用阴影图，可同时关闭三个选项。没有几何仍执行游戏效果栈，深度为天空；开光线查询时给雾绑定空 TLAS。正交没有透视级联投影；体素雾的太阳遮挡需要开启投影、太阳投影、渲染器光追阴影和雾场太阳光追。逐像素诊断按太阳实际投影开关和渲染器光追阴影设置发射太阳射线，不依赖体素预算。见 [ADR 0138](../decisions/0138-fog-camera-and-empty-frames.md)。

`NOVA_FOG_ORTHOGRAPHIC` 根据偏心投影为各像素计算不同起点，共用相机朝向。体素沿轴向截到近裁面，重投影用上一帧逆深度映射，不把固定的齐次 w 当作距离。逐像素从正交近裁面出发，透视则从眼点出发。体素仍从正距离 `fog.near` 起算，正交负近裁面之前的行为不能按透视体素类推。透明层可在正交体素雾中按自身深度取样；逐像素诊断无积分体可供前向透明物体采样。

**可玩诊断与离线传输分开**：`renderer.fog.reference = true` 是每像素沿视线步进的游戏后效（每帧 `referenceSteps` 个分层随机样本），可对静止画面多帧平均。Q6 的 `bench/scenes/q-fog` 与 `tools/nova_tools/fog_suite.py` 是内部比较，不是真值。`renderer.mode = "reference"` 配合 `renderer.reference.fog = renderer.fog` 才是追踪介质事件的离线路径。

两种游戏积分都在光线进入散射点之前求局部消光；太阳可穿过视野外体积，有限灯在灯心处截止。硬边均匀段使用交长，软边和三线性密度场用各交段的 `lightSteps` 个中点，默认 8。重叠光深相加，活动局部消光编译 `NOVA_FOG_LOCAL_EXTINCTION`，有网格时另加 `NOVA_FOG_GRID`。不同预算不复用旧历史。两种方法都累加视线光深并用气体共用的解析段积分，避免薄雾相消；`coverSky=false` 不再让逐像素诊断给天空上雾。限制和实测见 [ADR 0137](../decisions/0137-incident-fog.md)。

## 前向物体的雾和空气透视

空气透视和雾是 `renderer.effects` 里按深度缓冲工作的后处理。不透明的 `SlangMaterial`（写深度）因此和普通不透明物体一样正确；但**混合的物体**（`transparent` 材质、折射的 `transmission` 材质）不写深度，旧行为是按它们身后物体的距离上雾，所以玻璃罩在远处物体前面时被雾得太厉害，挂在天空前的透明球被当成无穷远。

现在一帧里有混合物体、并且雾或空气透视开着时（实现在 `lib/nova/render/haze.ts` 和 `renderer.ts` 的 `hazeEffects`/`runHaze`）：

1. forward pass 先画完不透明物体，然后把 `renderer.effects` 里**从头到最后一个开着的 `aerial-perspective`/`fog` 为止**的效果提前运行（顺序不变，云等在雾之前的效果也在其中），再画混合物体；效果栈在后面只运行剩下的效果，每个效果每帧仍只运行一次。折射用的场景拷贝因此也是已经上过雾的。
2. 空气透视体和雾的积分体通过 `ForwardHaze` 的表（`EnvData.haze`，slot 24，resolve 和 forward 共用的 EnvData 因此变成 112 字节）交给着色器；`forward.slang` 的 `applyHaze` 用与 `atmo_apply`/`fog_apply` 相同的公式，在混合表面自己的深度上先做空气透视、再做雾。混合物体的 draw 用 `instanceIndex` 最高位（`kHazeFlag`，用 `forwardInstance()` 读下标）标记；不透明的前向物体不带这一位，仍由后处理处理。折射透射部分（背景拷贝）已经带雾，不再重复。
3. 没有混合物体、或雾和空气透视都关闭时，`EnvData.haze` 为 `kInvalid`，一切路径与以前相同（没有额外的拷贝、dispatch 或采样）。有混合物体和雾时多一次整屏拷贝（提前运行的结果拷回 HDR）。

限制：每个混合表面按自己的深度上一次雾，它身后的混合物体不再被它的雾重复处理（后画的叠在前面的结果上，近似正确）；提前运行的效果看不到混合物体（它们不写深度），粒子等排在雾之前的效果会先于混合物体画出。参考模式（`mode=reference`）不执行这个深度缓冲和二次混合步骤。

## 项目密度网格（v3.19）

局部 `FogVolume.grid` 可指定不可变 `FogDensityGrid`。`fogpack.ts` 将体的变换、轮廓、散射颜色和网格起始位置写入记录表，后接去重的网格尺寸和 float32 样本。表和网格在同一个受资源跟踪的缓冲里，不新增根参数槽；只移动体时无需重传相同网格。只要有活跃网格，就编译 `NOVA_FOG_GRID` 变体，允许无格体与有格体并存。可玩体素注入与逐像素积分、离线相机与光子路径复用同一取样函数，传输算法不等价。无网格的可玩变体仍用原 80 字节结构。见 [用法与单位](../howto/top-quality-and-performance.md)。

## 性能与限制

- 2560×1440、RTX 5070 Ti Laptop：大气（LUT、天空、空气透视、环境贴图重建）约 0.5 ms，雾约 0.2 ms，合计约 0.8 ms（测量方法：同一场景开关对比的 `gpu_ms_p50`，见验收报告）。
- 行星是以相机正下方为中心的球，大气只随高度变化，水平移动不改变天空（相机在几十公里的范围内移动是正确的）。
- 空气透视和雾按深度缓冲应用；混合物体（透明、折射）在前向 pass 里按自己的深度上雾，见上面“前向物体的雾和空气透视”。
- 月相只有亮面比例（影响月光和圆盘亮度），没有月牙形状；月光散射（月光进大气、云）没有实现；星空是程序化的点，只在太阳低于地平线约 3° 以下时出现。
- 雾里的局部光阴影和全距离太阳光柱需要 DXR 1.1 光线查询；没有时局部光无阴影，太阳光柱回到级联阴影距离（`sun.shadow.distance`）。可玩雾的局部 `FogVolume` 不衰减进入的光，雾里没有多次散射近似。
- 参考路径追踪模式（`mode=reference`）中，启用且 `lightScene=true` 的 `Atmosphere` 直接追踪球壳体积，替换 `scene.environment`。太阳是大气顶的圆盘发射体，不把实时绑定方向光或天空贴图再加一遍。`groundHeight` 定义不透明球面在世界原点的高度偏移；若场景地形低于世界 `y=0`，应将该参考球面设在地形以下。参考继续采样气体散射和地面反弹，不使用 `aerialScale`、`aerialDistance` 或 `multipleScattering` 实时近似旋钮。局部体积和指数高度雾可通过 `renderer.reference.fog = renderer.fog` 共享；它们与大气在各自真实路径段上积分。详见 [ADR 0053](../decisions/0053-reference-planetary-light-transport.md)。
- 当前参考太阳路径没有月球输运（配置月亮时明确报错）；不读取实时焦散光子图，闭合水体的阴影和参考焦散仍需专项验证。`lightScene=false` 保持非大气参考照明，环境贴图和场景灯仍可独立使用。
- `Atmosphere` 改变光照靠重建环境贴图，DDGI 探针按自己的滞后（`gi.hysteresis`）跟随，快速的昼夜动画里间接光比天空滞后几十帧。
