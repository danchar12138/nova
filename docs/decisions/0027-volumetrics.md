# ADR 0027：体积（Q6）与画质度量 Q-Fog

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。对应 `docs/roadmap-quality.md` 的波次 W4 里的 Q6。

## 背景

体积雾（ADR 0010）注入时只有太阳的级联阴影图，局部灯在雾里没有阴影，太阳光柱只到级联阴影的距离；云（P12）只有太阳散射一项（单次散射加粉糖项），没有天空光、地面光和多重散射。目标：Q-Fog 对真值 FLIP ≤ 0.08；雾的 GPU 成本增加 ≤ 1.5 ms、云 ≤ +1.0 ms（2560x1440）；光线查询可用时，雾的阴影功能默认开。

## 决定

### 度量：`bench/scenes/q-fog`（程序化、确定）

三个视图（`view=`）：`hall`（40×56 m 暗厅，8 盏投影灯 + 24 盏小灯，浓雾和柱子）、`shafts`（日落、太阳高度 6°，柱廊 + 160 棵程序化树，到 900 m 的长光柱）、`clouds`（云层、太阳在地平线 5°）。视图名后可加 `-ref`（真值）、`-legacy`（关掉 Q6 的雾功能）、`-nofx`（关掉雾和云，量成本）、`-名字=值`（调参数）。工具 `tools/nova_tools/fog_suite.py`：FLIP、`--legacy` 基线、`--make-reference`、`--cost`（1440p 带和不带特效）、`--stability`（相邻帧 FLIP）。

**真值**：参考路径追踪器（`mode=reference`）没有参与介质，所以真值走蛮力路线，在**同一帧混合渲染之上**只替换体积，FLIP 隔离的就是体积：

- 雾：`fog_reference.slang`，每像素 48 个分层样本的蛮力步进，对静止相机的多帧取运行平均（600 帧），太阳和每盏投影灯的可见度都用精确的光线查询，光穿过全局高度雾衰减。
- 云：`cloud_reference.slang`，蒙特卡洛体积路径追踪（delta tracking、ratio tracking，太阳/天空/地面的下一事件估计，双瓣 HG，≤ 48 次散射），1200 帧 × 4 条路径。
- 真值图 `bench/reference/q-fog-{hall,shafts,clouds}.png`（hybrid，1280x720）。表面部分是混合渲染的，所以 GI 变化会让真值图一起变：hall/shafts 的真值在 GI 改动（Q1）后重生成过一次。

### 雾

- **局部灯阴影**：注入 pass 对每个体素读簇列表（`EnvData.lightGrid`，和光栅/混合的表面光照同一份），`castShadow` 的灯按亮度占比重要性抽样，每体素每帧 `shadowRayBudget`（默认 4）条射线，估计式 `term * vis * (casterSum / (w * rays))` 无偏；非投影灯照常加。时间重投影（`temporalWeight` 0.1）把噪声平均掉。
- **太阳光柱全视距**：太阳可见度用 TLAS 的光线查询（实例掩码位 1 = 投影），与 CSM 相乘（有阴影图时；没有阴影图只用光线）；没有光线查询时退回纯 CSM。
- **光穿过全局高度雾的衰减**（`lightExtinction`）：太阳和局部灯到体素的光学厚度用闭式积分（`fogOpticalDepth`），否则远处光柱偏亮。
- 设置：`renderer.fog.rayTracedSun / localShadows / localShadowRays / lightExtinction`（默认全开；`fogRayActive` 在有光线查询并且雾开着时让渲染器维护加速结构，光栅模式也是），`reference`、`referenceSteps`。
- 默认：雾开着且支持光线查询时全开（不需要额外设置）；不支持时自动退回旧行为。

### 云

- 太阳光学厚度：`lightSteps`（6）段立方间距步进到云顶（低太阳时最长 20 km，前两段带细节噪声）。
- **多重散射近似**：`scatterOctaves`（6）个倍频（Wrenninge 2015），每个倍频能量 ×`scatterEnergy`（0.5）、消光 ×`scatterExtinction`（0.4）、相函数偏心 ×`scatterPhase`（0.5）。
- **天空/地面光**：四个仰角带的 `envSpecular`（已含云层以外的大气），按到云顶的垂直光学厚度衰减，但至少保留 `skyFloor`（0.75；多重散射把光送进云芯），`skyExtinction`（0.08）；地面弹射 `groundAlbedo`（0.3）×（太阳×cosθ/π + 天空）；太阳周围的亮天空 `skyGlow`（0.6 球面度）当第二个太阳散射。
- **粉糖项**（`powder`）保留但默认 0：对真值反而更差（真值里没有“边缘变暗”）。
- 参数由对真值的坐标下降选出（`lightSteps` 6、倍频 6、`skyFloor` 0.75…；之后对 `scatter*` 的联合随机搜索 24 组没有更好的）。

## 测量（RTX 5070 Ti Laptop，hybrid，NRD 路径，headless TAA；FLIP 1280x720，成本 2560x1440）

| 视图 | 基线 FLIP | 结果 FLIP | 相邻帧 FLIP | 目标 |
|---|---|---|---|---|
| hall | 0.2158 | **0.0194** | 0.0026 | ≤ 0.08 达成 |
| shafts | 0.6681 | **0.0277** | 0.0088 | ≤ 0.08 达成 |
| clouds | 0.1887 | **0.0960** | 0.0034 | ≤ 0.08 **未达成** |

基线 = Q6 之前的渲染器（hall/shafts 用 `-legacy` 关掉 Q6 功能；云是旧着色器）。

成本（1440p，特效 pass，本机 headless TAA；窗口 DLSS 路径没有量，DLSS 只改变渲染分辨率，成本随之按像素数下降）：

- hall：雾所在的 effects pass 0.455 → 0.66 ms（+0.2）；shafts：0.388 → 0.458 ms（+0.07）。全帧带/不带雾的差值 hall 0.51 ms（`-legacy` 0.55）、shafts 0.19 ms（0.18），在测量噪声内。≤ 1.5 ms 达成。
- 云：整个云 pass 约 2.9 ms（1440p）。逐项消融：只留旧式光照（1 倍频、5 段光线、没有垂直光学厚度采样）约 2.35 ms；新增的垂直光学厚度采样约 0.4 ms，倍频与第 6 段光线约 0.12 ms，所以相对旧着色器约 +0.55 ms（≤ +1.0 达成；旧着色器没有保留副本，这是消融估计，不是直接测量）。

## 偏离与限制

1. **云的 FLIP 没有达到 0.08（0.0960）**。残差在侧向受光的云体：低太阳（5°）下云体比真值暗 15–20%，云顶偏亮偏红，倍频近似只能在两者之间折中（对 9 个参数的下降和 24 组联合随机搜索都停在 0.095–0.097）。要继续降需要光传输的体积缓存（例如在云层里存一张 3D 光照网格，由多散射传播填充），这是比参数调整大得多的改动；见 docs/known-gaps.md。
2. 雾是单次散射：多次散射的雾（浓雾里的光晕）没有；真值也是单次散射，所以度量不暴露这个差异。
3. `FogVolume`（局部体积）里的光不带光线查询阴影，也不进光穿过雾的衰减；只有全局高度雾带。
4. 光栅回退（没有光线查询）里局部灯在雾中仍然没有阴影图采样：没有做局部灯阴影图，按“光线查询可用时默认开”的目标，不支持的硬件走旧行为。
5. 云的 `reference` 与雾的 `reference` 是离线真值，不进正常渲染；`mode=reference` 本身仍没有介质。
6. 光栅模式本来不建加速结构；雾开着、需要射线（`fog.wantsRays`）且场景有实例时，渲染器（`fogRayActive`）也每帧维护它，多一次 BLAS/TLAS 更新（混合和光追模式本来就有）。
7. 真值图依赖混合渲染的表面，GI 改动后需要重生成（`--make-reference`）。

## 黄金图

超过 FLIP 上限、且热力图显示差异来自 Q6 的有意改动而重新生成的黄金图（FLIP 均值，旧图 → 新图重跑）：

| 黄金图 | 上限 | 变化前（对旧图） | 重新生成后 |
|---|---|---|---|
| examples/27-fog | 0.02 | 0.282（关掉 Q6 雾功能时 0.00008，即全部来自 Q6） | 0.0 |
| examples/38-weather | 0.03 | 0.123（差异只在云） | 0.0 |
| examples/40-terrain | 0.03 | 0.090（差异只在云） | 0.0017 |
| demos/open-world（default / raster / hybrid / pt） | 0.04 / 0.03 / 0.04 / 0.05 | 0.118 / 0.059 / 0.118 / 0.105 | 0.0016 / 0.0008 / 0.0022 / 0.0009 |

没有重新生成：examples/26-atmosphere（0.000001）、demos/ai-game（0.014，上限 0.05）。demos/hero-combat 超限（0.114，上限 0.09），但关掉 Q6 的雾功能后仍是 0.114，不是 Q6 引起的（并行的 GI 工作造成的漂移），所以没有动它的黄金图。open-world 的新图同时带进了并行 GI 工作当时的状态（树和地面上的差异）。

## Q6 第二轮（2026-12-09）：云内光传输缓存，做了，只把 clouds 从 0.0959 降到 0.0926，未达 0.08，默认关

**看图（clouds 机位，实时 vs 真值 vs 热图）**：热图的误差铺满所有云体，不是某一块：右上的大云实时偏暗偏灰（真值柔和、偏粉白，亮度比 0.77–0.82），低空远处薄云带在云底处差异最大，近太阳的云边偏亮（1.2–1.5）；云体整体亮度比 1.006，所以不是整体偏暗，是对比度和空间分布不对：真值的内部被多次散射填满，亮度平滑，实时的内部由 `exp(-tau)` 的八度近似决定，阴影一侧结构生硬。排除项：把视线步数 40 → 100/160 FLIP 不变（0.0932/0.0934），光线步数 6 → 12 变差（0.1054，现有参数是按 6 步调出来的），所以不是步进采样。把真值里的散射阶数限到 0（单次散射 + 天空/地面）后实时的 `scatterOctaves=1` 对它 0.21：实时的天空项 `skyFloor`（0.75）本来就在冒充多次散射，单次/多次不能干净拆分。新增诊断属性 `VolumetricClouds.referenceBounces`（真值的最高散射阶数，默认 48）。

**做法（`lightCache`，默认关）**：云层里一张 128 × 24 × 128 的世界空间网格（跟随相机，x/z 环绕寻址，格边 `lightCacheCell` = 250 m，覆盖 32 km；`cloud_light_source.slang` + `cloud_light_step.slang`，`cloudcommon.slang` 放共用的网格、太阳光学厚度和天空/地面项）：第一遍对每格算平均消光 σ 和一次散射注入 q = σ·S1（S1 = 太阳和光晕经云层的衰减 + 天空/地面光的各向同性平均）；第二遍是扩散方程 −∇·(1/(3σ)∇J) = σS1（反照率 1 的 P1 近似）的 Jacobi 迭代，J 是第二阶及以后散射的源函数（各向同性），空区当 Dirichlet 0（外推距离 2/(3σ)），结果在帧间保留（每帧 12 次迭代，第一帧 96 次）。行进里窗口内用 `J·lightCacheGain` 取代 `scatterOctaves` 的第 1 阶及以后，窗口外（外 1/5 渐变）退回八度近似；天空/地面光穿透份额窗口内换成 `lightCacheSkyFloor`（0.1，J 里已经带了天空的多次散射）。没有云（或 `lightCache = false`）时不建纹理、不建 pass。

**结果（q-fog clouds，对 1200 帧 × 4 路径真值，FLIP 均值）**：

| 配置 | FLIP |
|---|---|
| 无缓存（现状） | 0.0959 |
| 缓存，gain 1（物理值） | 0.2183（云内全白：粗格上源注入在单元中心、边界泄漏距离偏大，J 偏大约 25 倍） |
| gain 0.15 / 0.05 / 0.02（skyFloor 0.75） | 0.187 / 0.153 / 0.122 |
| gain 0.04，缓存内 skyFloor 0.1 | **0.0928**（窗口外退回 skyFloor 0.75；之前窗口外也用 0.1 时 0.1023，远处云带变暗） |
| 同上，格边 320 / 400 m | 0.0951 / 0.0973（窗口大了、格粗了，更差） |

对 `lightCacheGain`、`lightCacheSkyFloor`、格边的坐标扫描都在 0.093–0.10；缓存带来的是**更柔和的内部**（视觉上更接近真值），但 FLIP 只改善 3%。缓存把增益压到 0.04 才最好，说明粗格 P1 扩散的量级不对（格子比平均自由程大 10 倍，注入点在表面 1 个自由程内而格子给了半格泄漏距离），要真正逼近真值需要"表面薄层 + 内部"的两层模型或蒙特卡洛的缓存（真值每秒约 700 万条路径，扩到 1 万格每帧 1 条就要约 1.5 ms，超预算），这两条都比这轮大。成本：720p 无头整帧 GPU 2.63 → 2.88–2.90 ms（缓存 + 12 次迭代约 +0.25 ms，云不在场景里时没有任何开销）。

**决定**：缓存留在代码里、默认关（`lightCache = false`），因为 3% 的 FLIP 改善不值得改所有带云的黄金图（27-fog 之外的 38-weather、40-terrain、open-world 等）和 +0.25 ms；clouds 机位仍是 0.0959，未达标，如实记录。后续方向：两层（表面薄层 + 内部扩散）模型，或把缓存的源注入放到密度的亚格分布上。


## Q6 第三轮（2026-12-09）：分项对照，缓存只管太阳的多次散射，clouds 0.0959 → 0.0875（缓存开），仍未达 0.08，默认关

**分项对照（clouds 机位，把太阳和天空/地面分开，各自对真值）**：新增诊断属性 `VolumetricClouds.diag`（位 0 去掉太阳，位 1 去掉天空与地面光；行进和真值一样处理），真值各渲 300 帧。云像素上真值的亮度：太阳分量均值 0.079、天空/地面分量 0.182，即**天空/地面光占云辐射的 70%**；实时对各自真值的 FLIP：太阳分量 0.1025、天空/地面分量 0.0812（合起来 0.0959，不是相加）。真值的太阳项按散射阶数累加（云像素平均亮度）：0 阶 0.0707、≤1 阶 0.0809、≤2 阶 0.0867、≤4 阶 0.0937、全部 0.1225，**5 阶及以上占 24%**，是平滑的填充光；实时的 `scatterOctaves = 1/2/3/4` 对真值同阶 FLIP 0.043 / 0.053 / 0.063 / 0.074（阶数越高偏差越大）。所以缺的是太阳的高阶多次散射的空间分布，不是单次散射。

**候选的度量结果**：
- (c) 按分项最小二乘/下降（太阳分量对真值的太阳分量，天空分量对天空分量，每次评估 7 s）：太阳 0.1044 → 0.1024（`lightSteps` 7、`scatterPhase` 0.5，`scatterEnergy`/`scatterExtinction` 已在尖锐的最优上）；天空 0.0812 → 0.0806（`skyExtinction` 0.053、`skyGlow` 0.12）。**同一个参数族到头了**。
- (a) 太阳光学厚度图：先检验前提——光线步数 24（精确的光学厚度）并重新下降多散射参数：太阳分量 0.1061，比 7 步（0.1024）更差，说明光学厚度的精度不是瓶颈，深度图不会改善画质，没有做。
- 天空光按相函数/方位加权（每个仰角带的方位采样点乘以朝向眼睛的 HG 相函数，`skyPhase` 试验）：强度 0.5 / 0.75 时天空分量 0.0847 / 0.0868，最优在 0（不加权），已撤回。
- (b) 变体（做了）：沿用第二轮的 P1 扩散缓存，但**只缓存太阳**（源 q = σ·太阳项经云层衰减，天空/地面光不进缓存，仍用 `cloudAmbient`；天空光也进缓存时总 FLIP 0.0942，反而更差），并新增 `lightCacheFrom`（缓存取代八度的起始阶，默认 1）。对太阳分量（`lightCacheGain` 0.148）：0.1024 → **0.0903**（取代第 2 阶起 0.0927，第 3 阶起 0.0961；格边 250 / 375 / 500 m：0.0903 / 0.0902 / 0.0937；迭代次数 8–18 无差别）。配合缓存把天空光的穿透份额调低（`skyFloor` 0.33、`skyExtinction` 0.016、`skyGlow` 0.12：缓存里已有填充光，原来用 `skyFloor` 冒充的那份不再需要）：总 FLIP 对 1200 帧真值：**0.0959 → 0.0875**（120 帧；40 帧的下降时 0.0908）。

**成本（1440p，混合，本机）**：缓存开 − 关：effects pass 2.90 → 3.25 ms（+0.35），整帧 p50 7.15 → 7.51 ms；云整体（对 `-nofx`）约 +2.7 → +3.0 ms；相对旧着色器累计 +0.55 + 0.35 ≈ +0.9 ms（≤ +1.0 的边缘）。没有云时无任何缓冲、无 pass、不进 resolve（云是 effects pass，不进 resolve）。（测量时间段内 GPU 被外部进程占用，数字的噪声约 ±1 ms；effects pass 的差值较稳。）

**决定**：缓存保留、**默认仍关**，`lightCacheGain`/`lightCacheFrom` 默认值改成上面拟合的 0.148 / 1，JSDoc 里写明开缓存时的天空参数。理由：0.0875 仍高于 0.08；打开会改变所有带云的黄金图（38-weather、40-terrain、open-world 四个变体……）并 +0.35 ms。默认关时 clouds 仍是 0.0959，`examples/38-weather` 黄金图 FLIP 0.00001（不变）。**未达标**：剩下的 0.0875 → 0.08 在于太阳分量仍是 0.090（缓存是各向同性的填充，没有相函数方向性，粗格 P1 的量级要靠 1/7 的增益才对），天空/地面分量 0.081（单次 + `skyFloor` 近似；真值的天空光也有多次散射，缓存只管太阳没有解决它）。下一步：给天空光做第二个缓存通道（分开扩散，增益单独拟合，而不是把两者的源加在一起）、缓存里存方向性（P1 的一阶矩）；两条都要两倍的缓存成本。

## 分通道光缓存与低分辨率云积分（2026-12-09）

漫射缓存分别保存太阳、天空和地面的散射，方向项按需分配纹理。720p、120 帧的 `q-fog/clouds` 中，默认 FLIP 0.0959。细调三个光源通道后，完整分辨率的最佳结果为 0.0838；加入方向系数 0.35 得到 0.0842。缓存继续默认关闭。

`VolumetricClouds.marchDivisor` 可将云积分宽高各除以 2–4，默认 1。使用低分辨率时，合成 pass 用全分辨率的深度和云层边界决定结果。表面在云前时直接显示场景；在云内时追踪到表面；在云后时用双线性重建。对照参考图可见低分辨率积分的云边和部分远距离条纹。

| 积分配置 | 720p FLIP | 1440p 整帧 GPU p50 | 相对无云 |
|---|---:|---:|---:|
| 无云 | — | 4.50–4.51 ms | — |
| 调整光缓存，宽高各除以 2 | 0.0852 | 5.87 ms | 约 +1.36 ms |
| 调整光缓存，宽高各除以 3 | 0.0857 | 5.43 ms | 约 +0.93 ms |
| 调整光缓存，宽高各除以 4 | 0.0879 | 5.30 ms | 约 +0.80 ms |

三倍降分辨率时，增加步数的最佳 FLIP 为 0.0851，将 `lightCacheSkyFloor` 从 0.15 调到 0.05，FLIP 为 0.0849。此配置在 1440p 的三组开关配对增量是 +1.006、+1.057、+0.955 ms。将环境光参数提到每帧一次的预计算后，云积分和光传输缓存共享同一组天空带、太阳周边亮光与地面光。FLIP 维持 0.0849，三组增量降到 +0.767、+0.765、+0.734 ms，均低于 +1.0 ms。画质仍高于 0.08。改用太阳深度随机采样、不同步长分布和方向性环境相函数均未通过，保留原采样。

环境光预计算后，在已有配置上将 `skyFloor` 改为 0.25、`lightCacheSkyFloor` 改为 0、`scatterEnergy` 改为 0.56、`scatterExtinction` 改为 0.38、`scatterPhase` 改为 0.1、`steps` 改为 56。积分宽高各除以 1/2/3/4 时，720p FLIP 为 0.0820/0.0830/0.0834/0.0858。三倍降分辨率的 1440p 整帧为 5.72 ms，无云对照 4.48–4.52 ms。保留原默认参数，拟合配置用于复测。


## Q6 2026-12-09 fourth-round reproduction and cache-resolution test

The previously reported triple-resolution setup was rerun at 120 frames: FLIP 0.083427, reproducing the historical 0.0834. Coordinate tuning and a fixed-seed 100-point joint search found a repeatable minimum of 0.083181; seven repeats of the same 120-frame capture produced exactly the same FLIP. Candidate parameters: `skyFloor=0.2288178`, `skyExtinction=0.0155319`, `skyGlow=0.0994049`, `lightCacheGain=0.1370842`, `lightCacheCell=225`, `lightCacheSkyGain=0.0929392`, `lightCacheSkyFloor=0`, `scatterEnergy=0.5017342`, `scatterExtinction=0.346766`, `scatterPhase=0.1479384`, `steps=56`, `marchDivisor=3`. This remains above the 0.08 gate, so no runtime defaults or golden images were changed.

Doubling the light-cache vertical resolution (`kMsY` 24 to 48) did not help: FLIP was 0.083254, while the median paired 1440p cloud cost was +1.374 ms, above the +1.0 ms limit. The experiment was reverted.


A convolution-aware alternative phase model was tested and reverted. The existing high-order term approximates the 70/30 dual-lobe Henyey-Greenstein mixture by a single HG lobe. The experiment instead convolved the dual-lobe kernel in Legendre space (orders through 16), applying the configured phase contraction per additional order. At the previously reproduced three-quarter-resolution fit, the original phase scale 0.1 measured FLIP 0.083427; the convolution-aware kernel ranged from 0.083398 (scale 0) to 0.083534 (scale 1). The small best-case difference did not reach the 0.08 threshold and the additional shader work was not justified, so the implementation was removed.


A horizontal-resolution experiment held the cache window at 32 km while doubling the grid from 128 x 128 to 256 x 256 (cell edge 250 m to 125 m). At the established three-quarter-resolution fit (120 frames), Q-Fog clouds FLIP was 0.083463 versus 0.083427 for the 128 grid: no quality gain. Effects cost increased to 1.767 ms at 720p (from about 0.65-0.85 ms); total GPU p50 increased from about 2.38 to 3.57 ms. The larger grid was reverted; preserving coverage while increasing horizontal cache resolution is not a useful path for this fit.


A smaller range-preserving horizontal refinement was also tested: 192 x 192 cells at 166.67 m (same 32 km window), against 128 x 128 at 250 m. Q-Fog clouds FLIP was 0.083415 versus 0.083427, while effects cost rose from roughly 0.65-0.85 ms to 1.091 ms. The 192 grid was reverted; the negligible FLIP difference does not justify its cost.

## Optical quadrature and slanted ambient experiments (2026-12-09 Pacific)

The reproduced three-times-downsampled cloud fit measured FLIP 0.083181 against the independent cloud path-traced reference. Two-point Gauss quadrature measured a best FLIP of 0.087468, a near-weighted quadrature 0.085732, and symmetric quadrature with detailed density 0.127950. A horizontal, view-aligned offset of the ambient optical-depth integral measured a best FLIP of 0.083440. These experiments were reverted. The 0.08 quality gate remains open.
