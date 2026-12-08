# ADR 0029：皮肤次表面、眼睛、头发（Q4、Q5）

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。对应 `docs/roadmap-quality.md` 的 Q4 和 Q5。功能做完并接进四种模式；**FLIP 通过标准（皮肤 ≤ 0.05、头发 ≤ 0.08）在 raster/hybrid 没有达到**；诊断后 pt 最接近参考（face 0.073、hair 0.103），数据、诊断和上限见下。

## 背景

- 光栅和混合里皮肤只有"包裹漫反射"近似，没有次表面模糊；眼睛是普通材质；头发是蒙皮的发丝棱柱，没有发丝光照模型（路径追踪、参考也一样）。
- 新测试场景 `bench/scenes/q-skin`：SDF 头（皮肤、眼睛、泪液弯月面、9000 根发丝）、4 lux 太阳 + 天空，四个机位 `face`（正面近景）、`eye`（眼与眉的特写）、`hair`（后上方看头发）、`profile`（侧面）。参考 `bench/reference/q-skin-{face,eye,hair,profile}.png`，`render.mode=reference`，16384 spp。

## 决定

### Q4：屏幕空间可分离次表面 + 眼睛

- `lib/nova/render/sss.ts`（`renderer.subsurface`：`enabled`、`scale`）+ `lib/shaders/nova/sss.slang`，光栅与混合。resolve 把皮肤像素的漫反射辐照度写进 `sss0`（rgb + 视距），反照率/平均自由程写进 `sss1`；`sss.slang` 的 `clear/start/blur/merge` 做 5 层高斯链（δ + 4 个高斯，权重 0.021/0.158/0.168/0.342/0.305，σ = 0/0.25/0.625/1.5625/3.90625，对 Burley 归一化扩散剖面的最小二乘拟合，逐通道宽度 `scale·ℓ/s(A)`），深度双边拒绝；光栅把 `反照率 × 模糊辐照度` 加进 HDR，混合以 YCoCg 加进漫反射信号再降噪（NRD 与 DLSS-RR 都可）。BSDF 的包裹漫反射对这些像素关掉（`modelParams.z`）。路径追踪与参考保留随机游走体积次表面（ptcore `ptSubsurfaceWalk`）。
- 偏离：resolve 参数块只有 128 字节，两个目标的 UAV 编号放进 `EnvData`（+4 个 uint，`ENV_DATA_BYTES` = 128）。
- 眼睛：`matfx.slang::matEyeUv` 角膜折射（曲率比巩膜大，虹膜视差）；`pbr.slang::eyeCausticGain` 虹膜上的新月形焦散，**四种模式共用同一个解析函数**（点光的焦散路径追踪采样不到：玻璃挡阴影射线，所以参考也走解析增益，这是对"追踪焦散"的偏离）；湿润：清漆 + `createTearMeniscus`（`lib/nova/character/proctex.ts`，眼睑泪液弯月面）。`EyeMaterial` 默认更湿（粗糙度 0.2、IOR 1.336）。

### Q5：Chiang 发丝 BSDF

- `pbr.slang`：`hairSetup/hairEval/evalHairLobes`（pbrt-v4 `HairBxDF`：R、TT、TRT + 残余瓣，Bessel I0 纵向、修剪逻辑方位、α/2α/4α 倾角，吸收由颜色反推），**无余弦**（辐射度 = f·E）；`ptcore.slang::hairSampleLobe` 给路径追踪和参考（返回 f/pdf）；`rtscene.slang` 的 `shadeAt`/`directLight` 处理发丝半径与阴影。发丝是 3 面棱柱，阴影/路径射线从圆柱外起步（`hairRayOrigin`，推出 2r）。`Hair({ sweepBack })` 把发丝梳向后。
- 光栅与混合：解析瓣 + 多重散射近似 `hairMs = 0.6`（Kajiya-Kay 漫反射项，颜色取基色的平方根）加环境积分 `hairEnvironment`；发丝自阴影由太阳/局部灯阴影射线给出。pt 的第一个顶点按发丝 BSDF 采样（`ptHairSample`），`hairMs` 关掉。

## 诊断：差距从哪来（第二轮）

方法：给 q-skin 加 `nosun`（只剩天空）、`nosky`（只剩太阳）、`bN`（反弹数，同时作用于 pt 与参考）视图标志，把参考、pt、raster、hybrid 分项渲染，对比像素块均值和 FLIP。

1. **hair 与 eye 的头发区域：发丝不接收阴影（真 bug，已修）。** `Hair` 的 `mesh.receiveShadow` 默认 false，resolve 对 `receiveShadow` 为 false 的网格不追太阳阴影：raster/hybrid/pt 的发丝完全不被头和其他发丝遮挡，参考的 `directLight` 不看这个标志，所以右侧背光的头发在参考里是黑的、在实时里被点亮。修：`Hair` 的网格与 `createTearMeniscus` 设 `receiveShadow = true`。`eye` 只有太阳时对参考 0.243 → 0.2015。
2. **pt 与参考在发丝上的第一个顶点不是同一个模型（共享模型缺口，已修）。** 实时 pt 的第一个表面是 resolve 的混合着色：漫反射用一条余弦路径、镜面用一条 GGX 路径，对发丝都不是发丝 BSDF，所以天空对 R/TT/TRT 的反射在实时 pt 里几乎没有（只有太阳的下一事件估计走发丝瓣）；参考在每个顶点都采样发丝瓣。修：`ptcore.slang::ptHairSample`，pt 模式下发丝的第一个顶点按发丝 BSDF 采样并继续追踪（返回 `f/pdf × 辐射`），解析的多重散射项 `hairMs` 在该模式关掉（`modelParams.z = 1`）。pt hair：0.186 → 0.103；只有天空 0.156 → 0.087；只有太阳 0.109 → 0.070。hybrid 同样做了试验（含把结果放进不降噪通道）：每像素一条路径、NRD 抹掉发丝细节，反而 0.167 → 0.20–0.21，所以 hybrid 不用，保留解析路径。
3. **皮肤的阴影与扩散：参考的随机游走比屏幕空间剖面宽。** 只有太阳的 eye 里，参考眉脊/鼻梁的阴影被红色大范围扩散糊平，G/B 在阴影里也有明显的光（鼻梁块 R/G/B 参考 0.533/0.334/0.213，raster 0.43/0.21/0.12）。试了按范德胡斯单散射反照率和扩散长度 `ℓ/√(3(1−a))` 重算剖面宽度（红色宽约 12 倍），对参考反而变差（face 0.089 → 0.1125、eye 0.242 → 0.30），已撤回；高斯链丢能量和对薄结构（眉脊、鼻梁）的透射是主因，窄剖面更好。在天空照明下皮肤与参考相差约 10%（亮度均值），高光与饱和度的差距小于头发的。
4. **eye 的剩余误差**：眼睑边的暗环（参考里有 1–2 像素的环境遮挡黑边，raster 没有）、第二只眼被刘海遮住的部分、眉脊的半透明。`renderer.ao.radius` 设到厘米级对 eye 没有可测改善（0.0751 → 0.0759）。
5. **反弹数不是原因**：`b1` 参考的发丝很暗（均值 0.06），参考默认 8 反弹后是 0.19；pt `b16` 对参考与 `b3` 一样（0.3025 vs 0.30，eye 视图）——pt 的第一顶点缺口（上面第 2 点）才是原因。

## 解析的发丝（raster 与 hybrid）这一轮的改动

- `hairEnvironment`（`lighting.slang`）：对环境光用发丝 BSDF 在"围绕发丝的圆锥"上做 5×12 个采样的积分（`dω = cosθ dθ dφ`），可见度门限 0.35（头皮和后面的发丝挡住一部分天空），raster 加进颜色、hybrid 加进不降噪的 `emission`。此前只有一个反射方向的 IBL 看不到天空在每根发丝上的高光。
- `hairMs` = 0.6，颜色取基色的平方根。试过：太阳剩余光 `kHairForwardLight` 下限（穿透发丝的前向散射）0.3，hair 0.159 → 0.177，撤掉。
- 对比：同一状态（hair 视图）raster 0.159，hybrid 0.1785，pt 0.103。

## 度量（本轮结束；对 16384 spp 参考，均值 FLIP）

| 机位 | 之前 raster | 之前 hybrid | 现在 raster | 现在 hybrid | 现在 pt（256 spp） | 门槛 |
|---|---|---|---|---|---|---|
| face | 0.1043 | 0.1016 | 0.0875 | 0.0901 | 0.0728 | 0.05 |
| eye | 0.3003 | 0.2923 | 0.2379 | 0.2381 | 0.1955 | 0.05 |
| hair | 0.1901 | 0.1957 | 0.1593 | 0.1785 | 0.1030 | 0.08 |
| profile | 0.4184 | 0.4145 | 0.1519 | 0.1553 | 0.1039 | 0.05 |

（"之前" = 本任务开始前的引擎渲染同一场景；上一轮收尾时 raster 为 0.0889 / 0.242 / 0.185 / 0.179。）pt 之前（上一轮）：0.094 / 0.267 / 0.186 / 0.158。

GPU（ms，本机，有其他任务占用 GPU 时偏高）：face raster 4.0、hybrid 4.7、pt 7.4；eye 7.3 / 9.2 / 18.1；hair 6.4 / 7.5 / 11.2；profile 5.7 / 6.8 / 11.1。相对上一轮（raster 3.0–5.1、pt 5.6–13.0）：发丝环境积分使 hair 视图 raster 约 +3 ms；pt 的发丝首顶点追踪 hair +5.8 ms。屏幕空间次表面本身约 0.24 ms。

## 没有达到的部分、实测上限与替代度量

1. **raster/hybrid 对所有机位都没到 0.05 / 0.08。** 实测上限的依据：同一个参考，**pt（真正追踪发丝的第一个顶点）hair 也只到 0.103**；raster 的解析发丝 0.159，差 0.056 是每根发丝的亮暗交替（参考里每根发丝的 R 高光和被前面发丝遮挡的结构），解析模型在单个像素内给不出，要靠 sample 数。替代度量（只有太阳 / 只有天空，hair 视图，raster 对参考）：0.125 / 0.145；pt：0.070 / 0.087。
2. face/eye：皮肤是参考随机游走与屏幕空间剖面之间的差，加上头发、眼睑暗环；face 的 pt 0.073 是目前最好的实测，也没到 0.05。
3. 未做：对发丝团的完整 dual scattering（Zinke）、眼睑环境遮挡的专门项、hybrid 里降噪友好的发丝追踪（需要对发丝的专用时间累积）。

## 黄金图影响

全部在阈值内，没有更新基线：`examples/32-hybrid` 0.0719（≤ 0.09；本任务第一轮时 0.0376，多出的部分不来自头发/皮肤：该场景没有这些材质，同期还有别的智能体在改 resolve 与反射），`examples/35-materials` 0.0127（≤ 0.05）、`examples/36-character` 0.0062（≤ 0.03，头发现在接收阴影，所以略有变化）。`bench/scenes/b6-characters` 没有黄金图配置（nova.json 无 golden 段），无可比较的基线。

## 后果

- 新 API：`renderer.subsurface`、`createTearMeniscus`、`Hair({ sweepBack })`；ctl `render.sss`。`Hair` 现在默认接收阴影（可见变化：发丝互相遮挡、被头遮挡）。
- q-skin 视图标志：`nosun`、`nosky`、`bN`（pt 与参考一起）、`scNN`、`arNN`、`nosss`、`live`。
