# 已知缺口登记（对照 PLAN 与 ADR）

> 本文登记能力事实与历史证据。当前范围与优先级只由 [唯一现行计划](roadmap-look.md) 决定，不形成另一套路线。

状态截至 v1.0.1（2026-12-07）。这里把所有 ADR 里"推迟/不做/未验证"的条目重新过了一遍，对照当前代码核实它现在是哪一种情况。PLAN 正文冻结，所以缺口不改计划书，只在这里登记；决定做某一项时再写 ADR。

状态含义：**开放**＝没做、可以做；**有意不做**＝ADR 选了替代方案，不会再做；**需要外部条件**＝这台机器验证不了；**已完成**＝ADR 当时推迟、后来做了（ADR 正文是历史记录，不改，以这里为准）。

## 已完成（ADR 里写着推迟，实际已经做了）

| 条目 | 来源 | 现状 |
|---|---|---|
| 虚拟纹理（流送的大纹理、地形 GPU 虚拟纹理）、位移烘焙进虚拟几何 | ADR 0011 第 4 条 | Q9 做了（ADR 0032）：`VirtualTextureSet`、`Terrain({ virtualTexture })`、`VirtualGeometry.bakeDisplaced`；软件反馈 pass；静止近景 FLIP 对常驻 BC7 是 0.032–0.035（目标 0.02，未达到；诊断：颜色贴图单独 0.007，差异在法线贴图的软件采样，常驻 BC 对未压缩本身就 0.017，见 ADR 0032） |
| glTF 扩展贴图（清漆、光泽、透射、镜面强度、虹彩）、`KHR_materials_dispersion` 导入、`KHR_texture_transform` 任意角度旋转 | ADR 0019 | post-1.0 做了：打包槽 `clearcoatMap/sheenMap/layerMap`，`MaterialData.uvRot`，烘焙格式版本 5 |
| 动态障碍 `NavMesh.addObstacle/removeObstacle` | ADR 0009、0014 | post-1.0 做了（烘焙时标记不可走 + 重烘焙受影响的块；不是 DetourTileCache） |
| HZB 两遍遮挡剔除、网格着色器光栅 | ADR 0007 推迟 | P8 做了（ADR 0011） |
| `.pak` 档案 | ADR 0011 推到 P13 | P14 做了（zlib 的 NPK1，ADR 0017） |
| mp4 录像 | ADR 0018 第 4 条 | 1.0.1 做了（Media Foundation，ADR 0019） |
| 打包版 `input=` 回放 | ADR 0018 已知问题 3 | 1.0.1 修了 |
| UI 文字输入（输入框）在真实窗口里收不到文字 | ADR 0009 第 5 条 | post-1.0 做了：文本框有焦点时自动 `SDL_StartTextInput`，`input.textInput()` 手动开关；示例 47，真实窗口 SendInput 验证 |
| 音频总线、混响区、闪避 | ADR 0019 | post-1.0 做了：`audio.bus()`、`duck()`、`reverbZone()`，自写确定性 Freeverb，离线 `render` 可复现；测试 audio-bus.test.ts |
| 资产热重载 | ADR 0019 | post-1.0 做了：贴图、glTF、声音原地重载（句柄不失效），`ctl reload what=assets` 原地重载；示例 48 |
| 栅格模式分簇灯光 | ADR 0007、0019 | 1.0.1 之后做了（ADR 0023）：`lightcull` 分簇，1500 灯 82 → 8 ms，结果与逐灯循环逐位相同 |
| 透明/折射/`SlangMaterial` 物体的运动矢量 | ADR 0019 | 做了（ADR 0023）：前向遍后再画一遍写运动，占优处接管；DLSS 窗口下未验证 |
| BC7 纹理压缩 | ADR 0007 推迟 | 自研 BC7/BC5/BC4 编码器，glTF 与 `TextureLoader` 默认压缩（ADR 0024）：DamagedHelmet 显存 430 → 266 MB，FLIP 0.004；BC1/BC3、模式 0/2/3/4/7 没做 |
| 虚拟网格不进光追 | ADR 0011 第 6 条 | 光追模式用 `VirtualMesh.rayProxies()` 按视角大小选级的代理（ADR 0013、0031）；只对烘焙过的容器有效 |
| 虚拟几何体实例的运动矢量 | ADR 0011 第 7 条 | 保留上一次打包的实例矩阵，运动的虚拟实例有自己的运动矢量（ADR 0021） |
| 粒子的运动矢量 | ADR 0019 | 粒子和拖尾把自己的运动写进运动矢量，DLSS/TAA 不再拖影（ADR 0021） |
| 站立转身踏步 | ADR 0014 第 11 条 | `FootLock` 在两脚着地、身体朝向偏离 > 0.45 rad 时让最扭的脚抬起重新落脚（ADR 0021 第 6 条） |
| 带状拖尾、网格粒子 | ADR 0015 | `RibbonTrails`（相机朝向的带）和 `ParticleSystem` 的 `mesh` 选项（ADR 0021，示例 47） |
| 未追踪植被在光追阴影路径下投不出太阳阴影；不在局部灯阴影、反射、GI 里 | ADR 0019、`docs/roadmap-quality.md` Q3 | 太阳阴影先用补充阴影图（ADR 0019）；Q3（ADR 0031）又给植被加了限量的简化光追代理：植物进反射、GI、局部灯阴影和太阳阴影，度量见 ADR 0031 |
| 植被光追代理的限制 | ADR 0031 | 代理只装最近 `rayBudget` 棵、`rayDistance` 以内的植物（远处的植物不在反射/GI/局部灯阴影里，只有太阳阴影补充）；风不动代理（反射里的树不摆动）；alpha 镂空叶片在命中着色里是 alpha 测试，没有叶片透光 BSDF（叶子背光时不透光）；每次重填会让该物种的实例集变化，TLAS 重建在游戏线程上（B7 实测游戏线程 p50 与不进光追相同） |
| 虚拟网格没有 Mega Geometry 式簇 BLAS | ADR 0031 | 评估后不做：NVAPI 簇操作只有 NVIDIA 能用、构建里 `NVRHI_D3D12_WITH_DXRCLUSTER=0` 且 `third_party` 没有 NVAPI SDK、每个光追着色器要从虚拟几何页表读三角形；按距离选级的代理 BLAS 已让 q-foliage 的 rock/rock2 机位 ≤ 0.08（0.052/0.062） |
| ACES 2.0 色调映射（已是默认，ADR 0034） | ADR 0007 第 4 条、ADR 0034 | 着色器里解析实现（JMh、色调曲线、色度与色域压缩，无大 LUT），默认；Hill 拟合（`ACESFilmicToneMapping`）、AgX、Neutral 仍可选。偏离官方的地方见 post.md：没读到官方 CTL、输入输出都是 Rec.709（没有 AP0/AP1）、SDR 曲线只有 100 尼特一档（HDR 用 ADR 0034 的肩部曲线，不是官方的 1000 尼特档）、色域边界用二分法 |
| 雾里局部灯没有阴影、太阳光柱只到级联阴影距离；云只有太阳单次散射 | `docs/roadmap-quality.md` Q6 | 做了（ADR 0027）：雾注入用光线查询的太阳可见度（全视距）和簇列表里投影灯的每体素射线预算（时间重投影），光穿过高度雾衰减；云有多重散射倍频、天空/地面光、光晕。Q-Fog hall 0.2158 → 0.0194、shafts 0.6681 → 0.0277；云见开放表 |

| 镜面套镜面的反射（粗糙反射只一次反弹、金属在反射/GI 里是黑的） | `docs/roadmap-quality.md` Q8 | 做了（ADR 0030）：混合反射是一条镜面链（`renderer.reflectionBounces`，默认 8，重要性门限，玻璃界面链，缓存兜底），漫反射 GI 和辐射缓存的路径穿过金属，pt/参考的镜面弹跳不占反弹预算（参考已收敛）；Q-Mirror hybrid 每机位 ≤ 0.08；GPU 见开放表 |
| 混合/光栅模式没有焦散（太阳或灯经镜子、铬球、玻璃、水面网格聚到漫反射面的光），Q8 靠改场景回避 | ADR 0030（Q8） | Q11 做了（ADR 0033）：光子图，场景有投射体才启用；新机位 caustic-chrome/-mirror/-glass/-pool 混合 FLIP 0.058/0.069/0.047/0.078；有投射体的场景 GPU +0.5 到 +2.1 ms @1440p，FFT 海洋未覆盖（见开放表）。2026-12-11 按 ADR 0056 修正了斜面接收格面积；复验 hybrid FLIP chrome/mirror/glass/pool = 0.063371/0.081247/0.051005/0.077468，mirror 超 0.08 且未重出黄金图；单轮 on/off 成本差 +0.690/+0.812/+0.706/+0.795 ms 不是配对性能门禁。水体焦散总透射解析夹具误差 0.0055453，吸收分量误差 0.0091396 仍开放 |

## 开放（可以做，按价值排序）

Q11 修正模型后的当前证据单独按 ADR 0057 追踪：旧 mirror FLIP 不与新模型混比；内部临时 reference 的 FLIP 不是独立校准；1440p 焦散性能配对中位增量 `+1.918 ms` 未达既有 `+1.0 ms` 门槛。

| 缺口 | 来源 | 影响 | 代价 |
|---|---|---|---|
| 焦散的剩余：FFT 海洋（`Ocean` 后效）的水下接收面已有折射太阳的直接光合成（2026-12-10，见本文末尾与 ADR 0033，增量 +0.67 ms），但仍不在 TLAS 和参考里、没有对真值的 FLIP；有投射体的铬球 + 漫反射地板与全屏折射水池 GPU 1440p +1.4 与 +2.0 ms（目标 +1.0；读图延迟受限，小块哈希、去掩码、提前发出读都试过没有用，数据见 ADR 0033；下一步是降分辨率读图加联合上采样）；第三轮（2026-12-09）试了“首表面读图单独成 pass”，无效已撤回：成本在路径顶点上的随机读图（GI 命中点、镜中/水下链，铬球约 +1.0、水池约 +1.4 ms），相机直接看到的首表面只占约 0.2 ms，短路顶点读图则 FLIP 严重退化（ADR 0033 第三轮）。第四轮（2026-12-09）试了随机读图按波整体抽样（份额 0.5/0.25）：GPU 不变（chrome +1.4、pool +2.2）、FLIP 变差，已撤回：成本在 resolve 着色器的寄存器足迹，不是读图流量（ADR 0033 第四轮）；剩下的方向：把顶点读图的代码挪出 resolve 或改读辐射缓存里吸收了焦散的缓存值 | ADR 0033（Q11） | 海洋是对 FFT 高度场的屏幕空间步进，不在 TLAS 里，参考追踪器也不画它（没有真值）；保留自己的解析海底焦散图样；水用折射网格（水池机位）。全屏读图时每像素 4 次取数是大头 | 海洋：光子沿太阳方向对高度场步进、用斜率贴图折射再进 TLAS（中等）；开销：体素按 2×2×2 小块局部哈希，一个缓存行装下双线性的四个体素（中等） |
| 粗糙金属地板（`roughness` > 0.15）上太阳的光泽反弹对墙面的间接光，混合比参考暗约 8%：不是焦散，是 GI | ADR 0033 | 辐射缓存对金属顶点只走镜面瓣的穿过规则；`caustic-chrome` 机位因此把地板改成缎面瓷砖；旧 chrome 机位（金属地板，太阳 2.5 lux）不受影响 | 把粗糙金属算进光子投射体（光泽焦散）或让缓存存金属的镜面项（中等） |
| 云的光照对真值（蒙特卡洛体积路径追踪）FLIP 0.0960，目标 0.08 | ADR 0027 | 低太阳下侧向受光的云体比真值暗 15–20%，云顶偏亮偏红；倍频近似对参数调整已到极限（下降和联合搜索都停在 0.095–0.097）；第二轮（2026-12-09）做了云内光传输缓存（`VolumetricClouds.lightCache`，128×24×128 世界网格上的 P1 扩散，Jacobi 迭代帧间续算，ADR 0027“Q6 第二轮”）：clouds 0.0959 → 0.0926（+0.25 ms），默认关；第三轮分项对照（天空/地面光占云辐射 70%，天空分量对真值 0.081、太阳分量 0.103；真值太阳项 ≥5 阶占 24%）后缓存改成只管太阳的高阶散射（`lightCacheFrom`/`lightCacheGain` 0.148）：clouds 开缓存 **0.0875**（+0.35 ms，默认关；光学厚度图、相函数加权都无益，ADR 0027“Q6 第三轮”）；仍高于 0.08：太阳分量 0.090 和天空/地面分量 0.081 都需要结构（天空光单独的缓存通道、缓存存方向性） | 大：表面薄层 + 内部扩散的两层缓存，或蒙特卡洛光照探针（超预算） |
| 雾的光栅回退没有局部灯阴影（只有光线查询路径）、`FogVolume` 不带光线阴影和穿过雾的衰减、雾是单次散射 | ADR 0027 | 没有光线查询的硬件上局部灯在雾里无阴影；体积内光柱仍只有 CSM | 中等（局部灯阴影图采样 / 体积的光线查询） |
| 场景 JSON 读写、预制件 | ADR 0007 推到 P6，至今没做 | 编辑器工作流、AI 存取场景 | 中等；`Scene` 在 TS 里，需要序列化约定 |
| 可变速率着色；D3D12 Sampler Feedback（硬件） | ADR 0011 第 4 条 | 虚拟纹理已做（Q9，ADR 0032，软件反馈 pass）；硬件 Sampler Feedback 没用：NVRHI 没有暴露、软件反馈已够用；可变速率着色没有需求 | 中 |
| 自定义材质只走前向遍 | ADR 0019、0023 | 评估过，没做：resolve 没有每材质着色入口，要给混合/PT 的命中着色也加变体，收益小（见 render.md） | 大 |
| NRC（神经辐射缓存）、ReSTIR GI/PT | ADR 0012、0013、0026 | SHaRC 式辐射缓存已做（Q1，ADR 0026）：路径不再截断，混合模式 B2 相机 c 0.098；ReSTIR GI（pt 第一顶点复用）已做（Q2，ADR 0028）但**默认关**：Q-GI pt −24%，B2 城市 pt 相机 +35%，混合里没有收益（误差是偏差），没有完整 ReSTIR PT；缓存只存漫反射、场景变化靠历史衰减 | 中等 |
| 皮肤、眼睛、头发的追踪与累积（第四轮，ADR 0029） | ADR 0029（Q4、Q5） | **raster/hybrid 全部达标**（q-skin 对 16384 spp 参考，raster / hybrid）：face 0.022/0.022、eye 0.0486/0.0484、hair 0.035/0.035、profile 0.042/0.042（门槛 0.05/0.08）。做法：resolve 里发丝（`renderer.hairTracing.enabled`，默认开）与皮肤/眼睛（`hairTracing.skin`，默认关，q-skin 显式开）追踪路径追踪模式同一条路径（8 反弹，皮肤含随机游走），按运动向量自己累积（`frames` 默认 48）、绕开 NRD/RR。**代价与限制**：皮肤追踪 GPU 约 +9 到 +37 ms（1280x720，face 到 eye）；运动时回退成最近几帧的平均（噪声更大），光照变化有 1/frames 的滞后；需要光追硬件；DLSS 光线重建的窗口模式没有按 FLIP/目视验证发丝；眼睑边的泪液细线仍有可见差（eye 的残差主因）；薄片透射/厚度近似没做（被随机游走取代）。B2 101.6 fps、B6 68.5 fps |  已解决（有代价） |
| （历史）皮肤次表面、眼睛、头发与参考的差距 | ADR 0029（Q4、Q5） | 屏幕空间 SSS（raster/hybrid）、角膜折射与焦散、Chiang 发丝 BSDF（pt 与参考共用第一顶点）已做；q-skin 对 16384 spp 参考 FLIP（raster / hybrid / pt，第三轮后）：face 0.088/0.090/0.062、eye 0.239/0.238/0.168、hair 0.155/0.170/**0.035**、profile 0.154/0.153/0.085，**raster/hybrid 都高于 0.05/0.08**（pt hair 达标：发丝首顶点至少 8 反弹，GPU +5.7 ms）；raster/hybrid 的剩余分解（眉脊/鼻梁薄结构的 G/B 缺口、头发逐根亮度分布）见 ADR 0029 第三轮；pt 的皮肤第一顶点没有随机游走（硬阴影、可见毛孔）；q-skin 场景固定了 Hill 色调映射，其他质量套件的参考图是旧默认色调映射生成的；缺：发丝团 dual scattering、hybrid 里降噪友好的发丝追踪、眼睑环境遮挡、皮肤随机游走的宽剖面与薄结构透射；眼睛焦散是解析的（四种模式共用）；发丝环境积分使 hair 视图 raster +3 ms | 中等 |
| 无光追时局部灯没有阴影；光追下每像素只 4 条阴影射线 | ADR 0028（Q7） | 光栅回退只有太阳 CSM，没有点光/聚光阴影图；灯远多于 4 盏时按重要性抽样，噪声靠降噪/累积；hybrid q-lights court FLIP 0.073 > 0.06，64 盏灯 +1.94 ms | 小到中等 |
| NRD SIGMA（阴影降噪） | ADR 0012 第 4 条 | NRD 路径的阴影半影比 DLSS-RR 软 | 中等 |
| BLAS 压缩（RTXMU） | ADR 0012 第 6 条 | 显存 | 小到中等；多一个依赖 |
| 布娃娃（Jolt） | ADR 0014 | 玩法能力 | 中等 |
| 真正的 `DetourTileCache`（障碍现在是烘焙时标记 + 重烘焙块，大障碍群或高频增删时比 TileCache 慢） | ADR 0009 | 动态障碍的吞吐 | 大 |
| 色散的渲染（`dispersion` 已导入但不渲染）；没有槽的扩展贴图（厚度、镜面色、各向异性、虹彩厚度、清漆法线） | ADR 0019 | 材质导入完整度 | 小 |
| 全身 IK 按人形比例写死 | ADR 0014 第 8 条 | 角色质量 | 中等 |
| 八面体 impostor；两点式（剑身两边各一个点）的带状拖尾；网格粒子写深度/投影/半透明 | ADR 0015、0021 | 植被远景、特效 | 中等 |
| FSR 帧生成 | ADR 0008 第 4 条 | 非 NVIDIA 的帧生成 | 大，且验证需要设备 |
| 软光栅（近一像素的三角形） | ADR 0011 第 2 条 | 极端密度下的性能；B3 已远超目标 | 大 |
| **GPU 设备被移除的根因** | ADR 0018、0019 | 稳定性；目前是诊断加 `vgBackend: "cpu"` 的规避 | 未知，需要在 NVIDIA 或微软一侧继续缩小 |

## 有意不做（ADR 选了替代方案）

| 计划写的 | 实际 | ADR |
|---|---|---|
| ozz-animation、msdfgen、HarfBuzz、Steam Audio | 自研动画运行时、FreeType 位图字、自己的空间化与光线追踪声学 | 0009、0016 |
| 虚拟阴影贴图 | DXR 1.1 光追阴影，回退 CSM + PCSS | 0010 |
| LTC 面光源、完整 OCIO | 代表点法；OCIO 子集 | 0010 |
| RTXDI、nv_cluster_lod_builder、NRI | 自写 ReSTIR DI、meshoptimizer 簇 DAG、NRD 经 NVRHI | 0011、0012 |
| MaterialX 生成 Slang、Jolt 布料、Steam Audio | 映射到 OpenPBR；TS 位置动力学 | 0014 |
| GDeflate 的 `.pak`、档案加密、V8 快照 | zlib NPK1；加密无意义；快照要自编 V8，改用代码缓存 | 0017 |
| `engine/graph`、`engine/scene`、`engine/test` 的 C++ 实现 | 保留的接缝，功能在 TS 与 Python 里 | 0018 |
| Work Graphs、OMM、SER、RTX Mega Geometry、RTX NTC | 可选项，没有收益或没有条件验证 | 0011、0013、0014 |
| XeSS、dav1d、GameNetworkingSockets、OpenUSD | 可选模块，每个都要下载大 SDK | 0017 |

## 需要这台机器以外的条件

| 条目 | 说明 |
|---|---|
| 非 NVIDIA 硬件验证（P5-6、P9-4、P10-4） | 只在 RTX 上强制走回退路径验证过；没有在 AMD/Intel 上实测（ADR 0002） |
| 真实 HDR10 显示、HDR 下的 DLSS 帧生成 | 本机显示器 HDR 关闭。HDR10 的格式与数值已自动化验证（ADR 0034：离屏 R10G10B10A2 目标读回、PQ/BT.2020 公式、GPU 与 CPU 一致；`hdr=pq` 的交换链能创建并呈现、无校验错误），**观感**（峰值亮度、纸白在真实面板上的样子、系统合成）需要 HDR 显示器 |
| 真实声卡输出 | 自动化只验证日志数值与混音电平 |
| 帧生成时界面有没有重影 | 生成帧由驱动合成，引擎看不到 |
| 闭源再分发件的许可 | DLSS 模型、Agility SDK、DirectStorage 在仓库里；公开发布前必须核对（`third_party/VERSIONS.md`） |
| 干净机器上的"克隆 → fetch → build" | 参考机上验过，另一台机器没有验证过 |

## 性能回退与修复（v1.1.0 之后的画质特性，2026-12-09）

**现象**：`nova accept P15` 的 P15-1 里 B2 城市 1440p DLSS 质量 + 全部光栅功能从 98 fps（p95 10.19 ms）掉到 82 fps（p95 12.16 ms），GPU p50 +1.7 ms；pt 模式 Q-GI 的 GPU 比 ADR 0028 登记的多 1.0 ms（7.3 对 6.2 ms）。

**方法**：用 `git worktree` 检出 v1.1.0 和各波提交的 `lib/`，配同一个 nova.exe 构建（着色器和脚本运行时从 `lib/` 读，原生部分不变），在 B2 上逐提交测各 pass 毫秒；再在当前树里逐项消融（nova.json `render` 开关与着色器宏）。每个数是 3 次运行的中位数，单个 pass 的噪声约 ±0.1 ms。

| 阶段 | 提交 | resolve (ms) | tonemap (ms) | GPU p50 (ms) | 结论 |
|---|---|---|---|---|---|
| v1.1.0 | cabed05 | 2.72 | 0.06 | 8.72 | 基线 |
| W1/W2/W4a 辐射缓存、ReSTIR GI、无上限带阴影灯、体积雾阴影与云（ADR 0026-0028） | 952f22f | 2.73 | 0.06 | 8.71 | **零成本**（光栅模式里这些特性都没有被用到） |
| Q4/Q5/Q8 皮肤/发丝/眼睛、多次反弹反射（ADR 0029、0030） | fa67908 | 3.56 | 0.06 | 9.23 | **+0.83 ms resolve** |
| Q3/Q9/Q10/Q11 植被进光追、虚拟纹理、ACES 2.0、焦散（ADR 0031-0034） | c510319 | 4.05 | 0.41 | 9.98 | resolve **+0.5**，tonemap **+0.34** |

消融（当前树、B2、resolve 毫秒）：关焦散 ±0（焦散在 B2 里没有投射体，不跑）；`tonemap=aces`（Hill）tonemap 0.40 → 0.06；`rtReflections=false` resolve −1.2；`reflectionBounces` 8 → 0 resolve −0.57（多次反弹链本身的固有成本：0 → 1 段 +0.43，1 → 8 段 +0.14）；resolve 里去掉链的代码（编译期）2.76。

**原因**：resolve 是一个着色器，所有特性的代码都编进同一个核：发丝纤维 BSDF 与眼睛焦散（`BsdfInputs` 多了十几个字段）、皮肤 SSS 的第二份 `shadeSurfaceHybrid`、虚拟纹理采样（页表遍历 + 各向异性）、局部灯阴影候选数组（3 × 32 项）、焦散图查找、玻璃界面、路径追踪（`ptPath`、`ptHairSample`）、ReSTIR GI 存储、混合模式的降噪器输出。GPU 按核里最大路径分配寄存器，所以场景没有用到的特性也让占用率下降、光追命中着色变慢；这是“没有该特性的场景应该零成本”被破坏的地方。pt Q-GI 的 +1.0 ms 是同一个原因（pt 变体里的发丝、眼睛、虚拟纹理、焦散代码）。

**修法**（全部是编译期开关，画面逐位不变）：
- `resolve.slang` 按渲染模式编译成三个变体（`renderer.ts resolvePipelineFor`）：`raster`（`NOVA_RASTER`：没有降噪器表、路径追踪、光追 GI/AO、辐射缓存）、`hybrid`（`NOVA_NO_PT`）、`pt`；
- 按场景内容再关掉没有的特性：`NOVA_NO_HAIR`、`NOVA_NO_EYE`、`NOVA_NO_SKIN`（SSS）、`NOVA_NO_VT`（没有虚拟纹理槽）、`NOVA_NO_VG`（没有虚拟网格）、`NOVA_NO_DECAL`、`NOVA_NO_SSR`、`NOVA_NO_GLASS`（没有透射材质）、`NOVA_NO_CHAIN_OFF`（`reflectionBounces` 没设过 0）、`NOVA_NO_LOCAL_SHADOW`（没有带光追阴影的局部灯）、`NOVA_NO_CAUSTIC`（没有焦散投射体）。着色器里用 `isHairModel()`、`isEyeModel()`、`vtIsVirtual()`、`causticMapOn()` 等函数包住判断，宏定义时它们恒为假，编译器丢掉后面的全部代码；
- **粘性**：特性一旦在场景里出现过，该变体就保持编进去（不会来回重编）；新特性第一次出现时重编一次 resolve（开发时几百毫秒到几秒的一次卡顿）。**打包版要求记录运行覆盖到场景会用到的特性组合**（见 package.md 的“完整性取决于记录运行”）；
- ACES 2.0（`tonemap.slang`）：色域边界的 12 次二分之前先做一次探测——Mc / 0.75 处仍在显示色域内的像素（绝大多数）不需要边界，结果与二分完全相同；二分里与 M 无关的部分（`pow(J)`、`cos/sin(h)`）提到循环外。0.40 → 0.17 ms（Hill 为 0.06）。

**结果**（B2、窗口、DLSS 质量、3 次运行）：resolve 3.82 → 3.23 ms，tonemap 0.40 → 0.18 ms，GPU p50 9.94 → 9.1 ms，p95 11.8 → 10.8 ms；按验收口径（max(CPU p95, GPU p95)）11.16 ms = 89.6 fps（两次重复一致，82 → 89.6 fps；目标 ≥ 90 还差约 0.1 ms，在噪声之内，见遗留）。pt Q-GI GPU 7.3/7.0/6.8 → 6.17/5.94/5.78 ms（ADR 0028 记录 6.2/6.2/5.8）。FLIP 与“最终状态实测”表一致。

**遗留**：B2 离 v1.1.0 的 98 fps 还差约 0.6 ms：resolve 里多次反弹链（ADR 0030）的固有成本约 0.5 ms（每个命中点多算镜面回退、金属命中的环境采样；链的代码本身占寄存器），tonemap 的 ACES 2.0 比 Hill 多 0.11 ms（超越函数密集，要再快只能换成查表，会改变像素）。把链的后续段拆成单独的核（只对继续追踪的像素）是下一个可能的办法，没做。

**第二步：DDGI 混合 pass 与链的关闭路径（同日，`nova accept P15` 的 P15-1 在 89–90 fps 的噪声里反复横跳之后）**：用 B2 的各 pass 毫秒找还能省的地方，结果最大的一项不在 resolve 里。`ddgi_blend.slang` 把 64 条探针光线折进辐照度（10×10）和可见度（14×14）图集：每个纹素对每条光线都重新算一遍光线方向（球面斐波那契的 sin/cos/sqrt、旋转、normalize），可见度图集还对每条光线做两次 `pow(c, 50)` 和 `pow(c, 6)`；每帧约 1.2 万个探针更新，所以是 2.3 亿次“纹素 × 光线”迭代，每次十几个超越函数。方向与纹素无关：现在每个线程组把一块（128 条）光线的方向算一次放进 group shared，纹素只读它；`c^50 = c^32·c^16·c^2`、`c^6 = (c^2)^3` 改成乘法。累加顺序不变，数学上与 `pow` 相同（相差浮点舍入）。另一项很小：`reflectionBounces = 0`（链关闭）路径需要第二份命中点着色（`hitRadianceRc` 与 `hitRadianceRcBsdf` 各有一份 `directLight`、`makeBsdf`、探针查找），现在是粘性编译期变体（`NOVA_NO_CHAIN_OFF`，`renderer.ts` 的 `chainOffSeen`：渲染器从来没把 `reflectionBounces` 设成 0 就不编这份），约 −0.1 ms resolve 一侧的 GPU p50。ACES 2.0 查表**没做**（有了上面的余量，不值得冒画质风险）：tonemap 0.17 ms（Hill 0.06）的差额约 0.11 ms 是约 60 次超越函数；能换成 ≤ 256 项 1D 表的只有零散的几项（色调曲线、`acesNl` 及其逆），表的插值误差会直接进入色度 M，要保持 ≤ 1/255 需要的项数估计超过 ADR 0034 允许的小表；ADR 0034 的“解析实现、无大 LUT”保持不变（见其 post-1.0 说明）。

**结果**（B2、窗口、DLSS 质量、3 次运行，`accept_p7.check_perf` 的口径）：GPU p50 9.1 → 8.5 ms（pass 表里 gi 1.5 → 1.2 ms，resolve 3.22 → 3.2 ms、tonemap 0.17 不变；帧 p50 的降幅比 gi 的 pass 毫秒多，因为 pass 表是各 pass 的单帧采样，gi 在探针更新帧之间波动 1.2–2.1 ms），p95 帧时间 11.14–11.19 → 10.10–10.14 ms，**89.6 → 98.6–99.0 fps**（目标 ≥ 90，有余量；v1.1.0 是 98）。画质：`quality_suite.py --scene gi/mirror/foliage/lights --modes hybrid` 的 FLIP 与“最终状态实测”表逐项相同到四位小数（Q-GI hybrid 0.0724/0.0443/0.0282，Q-Mirror 0.0788/0.0747/0.0426/0.0471 与焦散四机位 0.0580/0.0694/0.0466/0.0778，Q-Foliage 0.0510/0.0390/0.0528/0.0350/0.0487/0.0524，Q-Lights 0.0593/0.0725）。`nova test --golden` 全绿。

**打包自检回归与修复（open-world，P15-5/P15-6，同一天）**：`nova package demos/open-world --verify` 退出码 2：自检段 `exit 0`、`errors 0`、FLIP 0.001，但 `warm_up: false`，所以 `ok` 为假（判定是 `rc == 0 且有截图 且 warm_up 且 compiled_pipelines == 0 且 errors == 0 且 FLIP ≤ 限值`）。**根因**：粘性变体让记录运行（`mode=raster/pt`、`view=cycle` 各自走到的变体组合）把 resolve 的多个变体都记进 `pipelines.txt`（open-world 共 65 条，其中 8 条是 resolve），打包版的后台预热线程要逐条建出这些 PSO；resolve 是整个引擎最大的核，驱动缓存是冷的时候（干净克隆里的第一次运行总是冷的）每个变体的 PSO 要几秒（`hybrid` 4.3 s，`pt` 更久）。自检只跑 200 帧（约 11 s 画完），进程退出时 `Gpu::shutdown` 置 `stopWarm` 并等当前这条建完就丢掉剩下的，于是日志里没有 `shader warm-up finished`。以前只有一个 resolve，预热几秒内做完，所以没暴露；预热本身没坏（热驱动缓存时 64/65 条 7.5 s 建完，没有现编管线）。**修法**：`Gpu::shutdown` 读环境变量 `NOVA_WARM_WAIT=1` 时不置 `stopWarm`，让预热做完并写日志再退出（玩家关窗口时没有这个变量，仍然立刻停）；`nova package --verify` 的自检运行带这个变量（`tools/nova_tools/cmd_package.py verify`）。B7 的包飞行检查（`accept_p14.check_hitches`，1800 帧）不受影响：它本来就跑到预热结束。粘性变体仍在记录里被完整覆盖：预热里没有现编管线，自检 `compiled_pipelines == 0`。

**B7 包飞行检查的启动竞争（`accept_p14.check_hitches`，P15-1 最后一项失败，同一天）**：失败信息 `[(6.405, 'nova fog inject (rt)', 226.67, 'cache')]` 的元组是 (日志时间 s, 名字, 毫秒, 来源)：不是运行到 226 s，而是**进程启动后 6.4 s、第 1 帧**里一条 227 ms 的管线，晚于"预热完成"日志 0.07 s。预热清单是完整的（43/43，含 `fog inject (rt)`，记录运行覆盖没有问题）。**根因**是时序：打包版第一帧里游戏线程和预热线程按同一个清单顺序同时建管线（resolve hybrid 驱动缓存命中也要 2.9 s，第一帧本来就停在这里），清单最后一条 `fog inject (rt)` 同时被两个线程建——预热线程在建，游戏线程也没找到预建对象，自己又建一遍（`origin=cache`，两个线程在 `createMutex` 上串行）；预热线程先写出"warm-up finished"，游戏线程的"pipeline ... ready"日志在它之后几毫秒，于是判定为"预热后创建、> 4 ms"。是否失败取决于最后一条是谁先落盘，所以前几次通过、这次失败。**修法**（`engine/gpu/src/gpu.cpp`，只动预热与取预建对象的同步，不改判定）：游戏线程要的管线正好是预热线程在建的那一条时，等它建完直接取（不再重复建）；游戏线程自己在建清单里的某条时，预热线程跳过它，并且在报告"warm-up finished"之前等这些条目被游戏线程记完日志（只等清单里的条目，清单之外的管线仍然按原判定：预热后现编或 > 4 ms 一律失败）。**结果**：预热 43/43 条，5.58 s（修前）对 5.62、5.79 s（修后，三次，没有变慢，也没有重复建）；预热完成后创建的管线 0 个（修前 1 个）。其它"按需"管线（雾 rt/非 rt、云、焦散、resolve 各变体）都在清单里（记录运行覆盖），不需要另外补；以后出现同类失败先看日志里该管线是不是 `f:1`、时间是否贴着"warm-up finished"。

**B7 帧间隔回退（v1.2.0 之后，`nova accept P15` 的 P15-1 只剩 B7 失败，2026-12-10）**：现象是 B7 渲染 85 fps、帧间隔 p99 29.1 ms、最长 45.7 ms，GPU p50 从 13.5 降到 6–7 ms（p95 不变），显存 11.4 GB（v1.2.0 是 2.4 GB）。**这不是"变快"，是画面坏了**：`ctl` 逐段看（`time.step` + `perf.get`）约第 450 帧起 upscale pass 消失、resolve 从 2.9 降到 0.9 ms，相邻两张截图逐字节相同（画面冻结）；`.nova/logs/sl.log` 里是 DLSS-D 的 `Dynamic scaling error ... RenderSubrect (1233x694) outside of Min (1280x720)`。**根因**：2c63bc4（海洋接收面拆成独立 pass）在 `Ocean.render` 里每帧 `ctx.acquire()` 一张接收面贴图，从不 `ctx.release()`，泄漏一张 render 尺寸的 rgba16float；约 450 帧后显存超过预算（`Renderer.updateVideoMemory`，80% 的系统预算），显存管理器把渲染分辨率逐步降到 35%，低于 DLSS 的最小渲染分辨率（50%），DLSS 评估失败，之后的画面不再更新，GPU 时间自然很低。逐提交测（B7、700 帧、`git worktree` 配同一个 nova.exe）：48061ca…f3161fd 显存都是 2.28 GB、upscale 4.7–5.1 ms、GPU p50 12.9–13.2 ms；2c63bc4 显存 9.57 GB、upscale 0.003 ms。其余五个可疑提交（云、角色追踪、焦散原型、太阳前向投射、玻璃提前返回）对 B7 没有可测的影响，`rayScene` 按需更新 TLAS 的 `accel.update` 每次 0.1–0.8 ms（只有地形块增减时 3–7 ms），没有粘性变体在运行中重编（日志里第 5 帧之后没有管线创建）。
**修法一（根因）**：`ocean.ts` 在 `main` 之后 `ctx.release(receivers)`。B7 显存 2.44 GB，GPU p50 13.2 / p95 14.6 ms，渲染 73 fps，与 v1.2.0 的 13.2 / 14.8 ms、72 fps 一致。
**修法二（尖峰，v1.2.0 就有，之前被 13 ms 的 GPU 帧掩盖）**：游戏线程 p95 21 ms、帧间隔最长 31–34 ms 的来源是地形（`terrain.update`）：一块 128x128 反照率贴图 6 ms 在一帧里做完；一次四叉树分裂一帧里建 4 块（每块约 1.5 ms 加 BLAS 和上传）；每块新网格出现还会让场景布局变化，`prepare` 重新打包全部约 4 万个实例（10–16 ms，见下面的遗留）。`terrain.ts` 现在：(1) 贴图按行分片，等待的块不超过 `textureBulk`（12）个时每帧最多用 `textureBudgetMs`（1.5 ms），起步和传送（块多）仍按整块做；(2) 非批量时每帧最多建 `buildsPerFrame`（2）块，一次分裂的 4 个子块分两帧建好，建好之前父块一直显示（不留洞），缺块超过 `buildBulk`（24）时（起步、传送）一次建完；(3) `build()` 去掉逐顶点的临时数组，索引用 `Uint32Array` 再转 16 位。结果完全相同的几何和贴图，只是出现得晚一两帧。
**结果**（B7、窗口、DLSS 质量、1200 帧、每组 2 次运行，三组）：显存 2437–2441 MB；游戏线程 p50 8.0 / p95 17.4 / p99 20.7 ms（修前 7.9 / 22.0 / 29.6）；GPU p50 13.2 / p95 14.5–14.6 ms；渲染 73.3–73.6 fps；帧间隔 p99 15.8–16.0 ms，最长 32.0、20.2、28.3 ms（修前 45.7）。B2 城市 DLSS 质量 98.2 fps（p95 10.18 ms）。40-terrain、open-world 黄金图 FLIP 0.0016、0.0017/0.0041/0.0031（限值 0.03/0.04/0.05，修前 0.0018、0.0015/0.0021/0.0017，地形细化晚一两帧所致），不更新。
**遗留**：B7 的最长帧仍有偶发的 28–32 ms（离 33 ms 的门槛很近）：每当可见地形块集合变化，`Renderer.prepare` 因布局签名变了而整体重新打包全部实例（B7 约 4 万个，11–16 ms，加上 GPU 排队）；让植被这类静态 `InstancedMesh` 在布局变化时只重新打包变化的部分（增量布局）是下一步，没做。

## 维护规则

- 做掉一项就把它移到"已完成"，并在对应 ADR 里追加"post-1.0 更新"（沿用 ADR 0018 的写法）。
- 发现新缺口写在这里，不要只写在 ADR 里。

## v1.2.1 候选的开放指标（2026-12-09）

- **Q4/Q5**。Q-Skin 无头全采样画质通过。DLSS Quality 窗口的眼睛与侧脸在 192 帧为 0.0517/0.0544，延长到 384 帧后为 0.0478/0.0487，低于 0.05；1440p 自动预算的 DLSS 窗口正脸与眼睛复测为 11.60/15.79 ms，均高于 10 ms。B6 已取得三个预热后的离线运动参考帧，RR 对参考的整图 FLIP 为 0.0867–0.0870。见 [ADR 0029](decisions/0029-skin-sss-eyes-hair.md)。 Additional 2026-12-10 measurement: Q-Skin at 576 frames / 255-sample cap with five camera-path bounces measured FLIP face/eye/profile/hair 0.024890/0.048884/0.046835/0.036462 (all pass); four bounces failed eye at 0.051019. At 1440p DLSS Quality with the automatic 1 ms budget, five bounces measured 10.93-11.03 ms face and 15.49-15.51 ms eye, still above the 10 ms target, so the five-bounce minimum is a partial optimization, not a pass of the 10 ms performance target. Partial-eye path tracing was rejected: iris-only FLIP 0.053496; a cornea-radius region barely passed at 0.049929 but gave no repeatable 1440p speedup (ADR 0029).
- **Q6**。云积分宽高各除以 3 后，首轮得到 1440p +0.93 ms、720p FLIP 0.0857。调整天空光直达比例并将环境光参数改为每帧预计算后，720p FLIP 为 0.0849，1440p 三组配对的中位增量为 +0.765 ms。成本通过 +1.0 ms，画质仍高于 0.08。进一步拟合后，全分辨率可达 0.0820；三倍降分辨率可达 0.0834，对应 1440p 增量约 +1.2 ms。见 [ADR 0027](decisions/0027-volumetrics.md)。
- **Q11**。四个焦散机位的混合 FLIP 通过 0.08；铬球和水池的 1440p 复测增量为 +1.67/+2.47 ms，均高于 +1.0 ms。FFT 海洋的焦散仍待覆盖。见 [ADR 0033](decisions/0033-caustics.md)。 2026-12-10 full-hash-key optimization reduced paired 1440p overhead to +1.580 ms chrome / +2.384 ms pool (four alternating pairs); both still exceed +1.0 ms. A stochastic first-surface lookup trial reduced Q-Mirror chrome overhead to +1.2525 ms but left the mirror FLIP at 0.079636 and pool overhead +2.361 ms; it was reverted (ADR 0033).

在上述门槛通过后重跑 P15，验收通过后创建 `v1.2.1` 标签。

## Additional candidate measurements (2026-12-09 Pacific)

Q4/Q5 remains above 10 ms at 1440p DLSS Quality with the automatic 1 ms budget. Face measured 11.380/11.387 ms and eye 16.260/15.967 ms. Primary visibility-hit reuse gave no repeatable gain and was reverted (ADR 0029).

Q6's best reproduced three-times-downsampled cloud fit is FLIP 0.083181. Optical quadrature and view-aligned ambient integration trials failed to reach 0.08 and were reverted (ADR 0027).

Q11's FFT ocean now has forward-projected, depth-resolved refracted solar flux with independent conservation/focusing/occlusion tests. The ocean example golden FLIP is 0.019296 and paired 1440p field cost is median +0.291 ms. Final receiver composition, underwater visibility, and receiver orientation remain open, so FFT ocean physical coverage is partial. Mesh-caustic overhead also remains above +1.0 ms. Early glass return experiments reached +1.522/+1.785 ms chrome/pool with passing pool/glass quality, pending regression (ADR 0033).

The completed P15 report in the working tree belongs to candidate 79a6ae7. Subsequent candidates require their own complete P15 run after the remaining supplemental gates pass.

## 2026-12-10 补充：海洋接收面、玻璃提前返回、Q4/Q5 门槛重述

- **FFT 海洋（Q11）**：水下接收面的直接太阳项按折射太阳合成（平水 Snell、精确 Fresnel、聚焦、RGB 吸收、接收面 BRDF 与朝向、水下遮挡；环境光、间接光、自发光不动），做成独立 `receivers` pass。1440p 混合 `ocean.caustics` 开关配对（五组）增量中位 **+0.666 ms**、最高 +0.911 ms，达到 ≤ +1.0 ms；raster/hybrid/pt 420 帧 `validation=on` 0 错误、0 存活对象；`examples/39-ocean` 黄金图有意更新（对旧图 FLIP 0.131，旧图的程序化焦散把未经水吸收的海底提亮偏青，新图更暗更物理），40-terrain 与 open-world 未变。`PostContext.rayScene()` 新增字段全部可选，已有实现不破。**仍缺**：多解输运的方向分布、对真值的 FLIP（海洋不在 TLAS 与参考追踪器里）、水下相机贴海底最坏情形的性能数据。见 [ADR 0033](decisions/0033-caustics.md)。
- **网格焦散 GPU（Q11）**：玻璃相机路径提前返回与无局部灯编译特化已合入，画质不退化，但铬球/水池的 1440p 开关增量仍高于 +1.0 ms（最近一次三组中位 +1.709/+1.903 ms），**未通过**。
- **Q4/Q5 性能门槛重述**：原目标“1440p DLSS Quality + RR 整帧 ≤ 10 ms”改为“追踪增量 ≤ +1 ms，并记录该场景的绝对成本与成因”。同构建三组配对：追踪开 − 关 face **+0.38 ms**、eye **−0.78 ms**（达到重述后的门槛）。**绝对值未达**：face 约 11.0 ms、eye 约 15.2 ms；追踪全关时 face 约 10.7 ms、eye 约 16.0 ms，成本是 RR upscale 约 4.5–4.9 ms 加混合着色 resolve（face 约 3–4 ms、eye 约 7.2 ms；眼睛特写占满全屏是最坏情形）等固定成本。画质（q-skin FLIP）通过。见 [ADR 0029](decisions/0029-skin-sss-eyes-hair.md)。

## v2.0.6 参考接触标定补充

[ADR 0083](decisions/0083-analytic-contact-and-independent-solver-limits.md) 在原 0.004 解析门槛下验证了九种微小接触和变换条件。Nova 全部通过，未修改的 Mitsuba 3.9 CPU 与 CUDA 均有五种条件越过遮挡体并出现约 0.960 的解析误差。两种子的收敛不能消除该数值偏差。

原林下三个机位的 0.006 整图失败继续开放。仍需量化其中的接触与法线语义贡献，取得独立可信的整图证据。这份诊断不改变旧失败状态，不证明完整照片级或首轮 AAA 能力，不新增默认内容与外部运行时依赖。

## v2.1.0 标准适用性与工作流补充

依据 [ADR 0084](decisions/0084-versioned-criteria-and-trial-feedback.md) 和最新用户授权，原林下整图 0.006 协议保留为历史失败与特定夹具诊断，不再作为全路线统一前置。对其他任务的结论需要相应的适用证据，既不追认旧协议通过，也不以旧差异否定无关能力。

本地回放已支持修订、只读查询和失败诊断。首轮独立任务、照片级上限和可玩规模的独立证明继续开放。回放快照没有覆盖任意外部导入和全部内容依赖，记录没有签名或外部时间戳，不能用作防篡改审计。

## v2.2.0 reference 与离线闭环补充

[ADR 0085](decisions/0085-scene-linear-reference-radiance.md) 取消了 reference 默认 32 的单样本亮度截断，新增曝光前 float32 读回，并用编译期变体保留非有限路径被清零的故障标记。解析常量高亮环境能验证这些数值功能，有限反弹、浮点范围和物理模型仍各有边界，原林下整图失败没有重测。

[ADR 0086](decisions/0086-resumable-offline-and-project-input-evidence.md) 提供可恢复 HDR 离线作业和更广的项目内容快照。scRGB EXR 包含显示侧曝光与色调映射，定量场景辐亮度使用 readRadiance。快照排除根目录 .git、.nova、node_modules、saves 和本次输出，链接输入明确报错，安装包、外部数据、驱动、编译器与运行时 DLL 尚未完整封存。清单没有签名或外部时间戳。

独立陌生任务首轮评估、跨题材照片级作品和可玩规模证明继续开放。camera motion blur 仍只覆盖已有的平移近似，不能据此声称完整的时间维度光传输。没有自动降档或最高档 FPS 门禁。


## v2.3.0 相机曝光轨迹补充

[ADR 0087](decisions/0087-time-sampled-reference-camera.md) 用逐射线均匀快门轨迹替代 CinemaSequence 的端点差平移近似，支持平移、目标方向、up 滚转与 FOV，并保留分段时间和端点停留。七项真实 DXR 解析图像、GPU 射线三角函数核对、元数据读回及累加重置回归通过。v2.2.0 的平移近似限制作为当时事实保留。

当前仅支持静态几何、材质、灯光和介质中的透视相机轨迹，光圈和焦点固定。动态场景、形变、时变光源与介质、滚动快门、任意快门响应、正交运动和跨水面时切换初始介质仍开放。线性 look-at 插值契约公开，不提供任意旋转轨迹的正确性承诺。开发者解析回归不替代独立整图、陌生任务、真实盲评或照片级作品证据。


## v2.4.0 原始 FLOAT EXR 补充

[ADR 0088](decisions/0088-float32-radiance-export.md) 新增公共 encodeExrFloat，项目可直接保存 readRadiance 的曝光前 float32 RGB。四个实际文件经可选外部解码器逐像素逐位复核通过。既有 nova cinema 的默认 scRGB EXR 仍保留显示侧曝光与色调映射，原始数据导出由项目通过公共 API 显式调用并另存采样元数据。

目前编码同时持有完整输入与输出，无压缩、任意通道、多部分与分块流式能力。色度和单位由调用方负责记录，不能把任意输入当成已校准物理量。格式互操作回归不等于独立光传输、照片级作品、陌生任务首轮完成度或真实盲评证据。


## v2.5.0 回放运行时来源补充

[ADR 0089](decisions/0089-trial-runtime-provenance.md) 在项目快照之外记录 exe、版本与公开 TS/shader 库，并保存可读库副本。执行前后分别核对项目与运行时，运行期间库或二进制变化会留下失败。status 分组公开运行时条件，旧 schema 的缺失条件继续保持未知，未补造历史来源。

安装包、任意外部输入、DLL、编译器、驱动与设备状态仍未完整封存。摘要和本地历史没有签名或独立时间戳，不构成防篡改审计或完整复现环境。工具单元故障注入和真实回放功能回归均属于开发验证，独立陌生任务首轮 AAA、真实盲评、完整照片级作品和可玩规模证明继续开放。


## v2.6.0 体积吸收补充

[ADR 0090](decisions/0090-unfloored-volume-absorption.md) 移除了路径、反射、光子和 forward 的 0.001/0.0001 透射率下限，合并共享 Beer-Lambert 计算，零通道在正长度下不再漏光。最终同一夹具证明旧模型六项有五项失败，新模型六项通过，二十组 GPU 探针通过，四种模式实际运行并包含光子发射。

解析图像只校验指定局部路径的吸收。四模式检查属于编译和运行烟测，不能据此声称各模式独立整图正确。普通 float32 和次正规数行为仍有边界，嵌套介质、色散和完整介质阴影未由本次解决。原林下整图与独立首轮、照片级作品、可玩规模证明仍开放。


## v2.7.0 封闭介质直连光补充

[ADR 0091](decisions/0091-reference-medium-direct-light.md) 在 reference 编译期变体传递当前介质到直连光采样，修正有限连接漏吸收与被介质排开的大气仍重复消光。最终相同八项实际图像夹具，旧模型五项失败，新模型全部满足保持不变的解析余量。

当前验证限于连接完整位于一个均匀封闭体的局部场景，叶片和无镜面标准表面分别校验。跨折射边界、嵌套介质、任意边界分段、无限环境连接与可玩模式对等能力尚未由本项完成。没有取得完整独立整图、照片级作品、真实盲评或陌生任务首轮完成度的新通过结论。


## v2.8.0 reference 几何可见性补充

[ADR 0092](decisions/0092-reference-geometric-visibility.md) 将 reference 的实际几何可见性与烘焙材质 AO 分开。旧模型在最终九项相同图像夹具中有四项数值失败，新模型全部满足预先声明的限值，几何遮挡继续正确阻光。readRadiance 公开 visibility=geometry，其他可玩变体保留此前材质 AO 语义。

此局部点光和常量环境回归不能证明任意材质、完整微结构、独立整图或照片级作品。可玩路径对等能力、其他介质、色散和时间维度继续开放。原林下失败、独立陌生任务首轮评估、真实盲评及可玩规模缺口保持。

## 材质实现可观察性 · ADR 0093

公开 inspectMaterialSupport 与 Renderer.inspectMaterials 可观察内置材质的已核实限制，但不会实现缺失功能。v2.9 自定义 Slang 只有前向入口，没有内置射线 BSDF，reference 主射线也使用默认编码。色散和独立清漆法线仍有公开限制。v2.10 的 reference 先保留法线双轴，v2.11 在可玩模式同步此语义并修正独立粗糙度、金属度贴图。诊断不是完整能力认证，不影响自由扩展，也不代表照片级或独立首轮评估通过。


[ADR 0095](decisions/0095-material-inputs-and-graphics-variants.md) 给项目开放图形管线编译变体，不等于自定义材质进入射线 BSDF。独立金属度纹理描述视图随渲染器资源缓存释放，未测长期海量纹理轮换的上界；独立输入各用自己的采样器，但既有 Texture 转换仍以 wrapS 和 magFilter 选择地址和过滤，不能据此声称已独立支持 S/T、min/mag。虚拟页试验只覆盖光栅可见面的运行时生成页，不能证明射线不可见区或 reference 自动流送到最高分辨率。照片级整图、独立陌生任务、真人盲评和可玩规模仍开放。

[ADR 0096](decisions/0096-renderer-resource-ownership.md) 修正 P7 观察到的未显式释放，不代表全局资源或长期显存已验证。末次 P7 仍有 7 条计时池告警和一次空累积读回负例拒绝日志。

[ADR 0097](decisions/0097-exact-graphics-requests.md)、[ADR 0098](decisions/0098-observation-not-prescription.md)：已修复超分、帧生成、Reflex 和 RR 的已知替换与误报。实机只覆盖一台高上限 GPU；256×144 未触发预期低分辨率错误，低上限设备、热重载与跨渲染器动态切换仍需实测。Streamline 有初始化与资源警告。部分光栅光追开关仍依赖设备支持；宿主配置和单次快照不能证明逐帧同画质。评审不再把未使用内置预设、天空或阴影判作不合格，但还没有真实陌生任务评估数据。

[ADR 0099](decisions/0099-project-ray-surfaces.md)：v3.1 允许项目显式编写不透明命中表面。未指定时仍是可查询的默认编码。未开放自定义 BSDF 采样、PDF、命中候选、介质边界或自定义发光面直接重要性采样。前向和射线外观由项目分别负责。已测 reference 的选定直接和反弹路径、可玩反射；DDGI、辐射缓存、焦散和海洋传递同一程序定义，但未分别证明其项目函数输出的定量正确性。模块组合过多时编译成本与缓存规模待测。独立林下失败仍保留。

[ADR 0100](decisions/0100-frame-slot-timers.md)：v3.1.1 对每个轮转槽独立保留 256 个计时标记（含两个引擎标记）。超额时逐段计时不可用，GPU 命令继续。P7 计时告警从 7 条降至 1 条，保留刻意超额的压力回归。该变化不代表帧时间变短或画质已验证。

[ADR 0101](decisions/0101-sun-shadow-routing.md)：前向物体入画不再切换其他接收面的太阳阴影。前向自身仍用完整级联；混合场景最多同时使用两套深度图，未量化长期显存、雾与海面接收误差。DXR 1.1 已是原生设备准入要求，不能将源码条件分支当作无 DXR 设备实测证据。局部灯阴影开关、正交机位以及跨硬件固定档位仍需继续核对。

[ADR 0102](decisions/0102-local-shadow-controls.md)：v3.2.0 已验证可玩模式不透明主表面的点、聚光和矩形灯开关、静止 pt 重积累与 DDGI 启动值。前向局部灯遮挡、移动时域稳定性、虚拟网格接收的独立像素对照、雾、正交相机和跨硬件画质仍缺证据。

[ADR 0103](decisions/0103-reference-dispersion.md)：v3.3 的 `MeshPhysicalMaterial.dispersion` 在 reference 透射路径使用 RGB 三折射率近似，已测平行玻璃。可玩模式、单独的焦散光子图不按波段拆分。光谱、棱镜实拍、嵌套介质以及独立清漆法线仍缺实现或证据。

[ADR 0104](decisions/0104-coat-normal.md)：v3.4 在四种模式支持独立清漆法线，已核对主表面高光、离线反射、光栅透明前向和 BC5。未对虚拟纹理、形变网格、掠射角、其他间接光缓存或实拍 BRDF 逐项验证。可玩模式色散、完整多层散射与独立整图仍开放。

[ADR 0105](decisions/0105-trial-delivery-audit.md)：`trial --audit` 支持跨回放交付对照、需求关联及用量缺口。回放只覆盖已记录尝试，作者关联不证明需求满足，增量并非账单核验。副本未脱敏、未签名，无法保证来自独立外部会话或未截断。仍无陌生任务首轮质量实测结论。

[ADR 0106](decisions/0106-finite-light-segments.md)：v3.5.1 修正 reference 直接光的毫米尺度、球灯投影权重和吸收端点。未验证可玩路径与其近场等价，配光仍按灯心，解析灯不是可见几何体。没有关闭复杂场景整图、真实盲评与陌生任务缺口。

[ADR 0107](decisions/0107-shared-linear-light-mips.md)：v3.6 共用线性光 mip 生成，保留奇数纹理边缘并验证上传长度。normal 由公共函数显式选择，运行时不推断用途。射线纹理仍取 mip 0，独立 S/T 与 min/mag 采样器、alpha 覆盖及 HDR 自动链仍开放。没有作品质量或大规模流送通过结论。

[ADR 0108](decisions/0108-independent-texture-samplers.md)：v3.7 的 Texture 转换开始保留独立 S/T、min/mag/mip，GpuSampler 可控制 U/V/W。三维原始上传不再重复首片，公共写入对完整体积范围先拒绝错误。此前 ADR 0095、0107 的对应采样限制已局部关闭，glTF minFilter 全枚举导入、虚拟纹理、射线 LOD 及独立作品评估继续开放。

[ADR 0109](decisions/0109-gltf-sampler-import.md) 记录 v3.8 的六种 glTF minFilter、无 mip 链路和扩展采样冲突诊断。28 组合与 GPU 级数通过，格式版本 7 一次重烘后复用。公共库旧 11 条类型错误已修并纳入完整检查。非法 sampler 索引仍可能默认化，扩展纹理打包、射线 mip 0、alpha 覆盖、HDR 自动链及独立作品评估继续开放。

[ADR 0110](decisions/0110-invalid-gltf-samplers.md) 在 v3.8.1 关闭上述无效 sampler 默认化缺口。44 个索引、表项、枚举类型和范围状态均明确诊断并保留有效贴图，原生逐头检查一致。扩展打包不再让无效采样通道排斥其他通道，缓存格式 8。整个 glTF 的 schema 验证及其他类型索引检查尚未完成，不能外推为全部输入保真。

[ADR 0111](decisions/0111-editable-parameter-types.md) 在 v3.8.2 修复 param 默认推成不可编辑字面量的问题，并在注册前拒绝非有限和越界初值。重复注册类型冲突明确报错。显式联合类型只约束 TS，ctl 没有 choices 元数据校验，范围元数据本身与重复注册配置冲突仍待核查。监听器副作用不能自动回滚。API 索引合并函数重载，无新增框架依赖或内容。

[ADR 0112](decisions/0112-independent-material-uv-sets.md) 在 v3.9 实现 Texture.channel 与 glTF texCoord 的独立选择。68 个渲染状态、24 个逐槽 GPU 状态和四模式透明裁切阴影通过聚焦验证。射线 mip 0、虚拟几何缺少 UV1、UV1 平滑切线协议、前向高度与细节法线原有范围及 UV1 虚拟纹理流送压力仍开放，没有照片级整图或独立作品结论。

[ADR 0113](decisions/0113-virtual-ray-attributes.md) 在 v3.10 保留 bakeMeshes 会话内的完整与简化光追网格属性，公开 sourceVertices 映射，修复混合批次法线丢失及无光照贴图 RGB 遗漏。NVG1 磁盘与光栅仍只有 UV0，文件 open 不恢复原始快照，极低目标可生成空代理。物理材质简化代理的早期反射差异约 0.106 仍是未关闭诊断，UV 与 alpha 的隔离验证不能代替几何及间接光等价。没有整图物理、作品或独立任务通过结论。

[ADR 0115](decisions/0115-ray-proxy-updates.md) 在 v3.10.2 修复动态代理预算、实例变换与切换来源后仍使用旧缓存的问题。追踪缺失来源和空代理变为明确诊断，不自动替换画质。NVG1 仍不带原始射线数据。过程网格的旧烘焙缓存只按路径和数量判断，改动输入后仍可能复用不匹配的光栅几何，后续需修复。

[ADR 0116](decisions/0116-virtual-bake-identity.md) 在 v3.10.3 修复同名程序化缓存误用，补齐项目网格的索引分界与压缩选择，混合批次的光栅属性和 half2 进位已做 GPU 回归。缓存名只用于本地复用，不提供存储完整性证明。已有 NVG1 不会自动重写，不增加 UV1、颜色和切线。程序化光追源的纹理坐标、损坏页读入诊断与跨设备流送仍需后续验证。

[ADR 0117](decisions/0117-virtual-ray-streams.md) 在 v3.11.0 补齐程序化光追源 UV0。32 spp 粗糙反射相对理想纯色仍有 0.03125 的逐通道差；解析 UV 重建只验证属性，不证明反射模型正确。损坏页诊断、物理代理差异与跨设备流送仍开放。

[ADR 0118](decisions/0118-virtual-page-delivery.md) 在 v3.12.0 修复短读冒充驻留和粗页不足静默漏绘。CPU 和 DirectStorage 均实测缺页，CPU 同渲染器修复后恢复像素。校验结构范围不等于逐页内容校验；相同长度的数据替换、跨设备及长距离流送仍缺证据。显存超预算只报告，旧文档中的运行中自动缩池和降分辨率说明不适用。

[ADR 0119](decisions/0119-replay-value-evidence.md) 在 v3.12.1 修复回放用调试简写比较导致的假通过。v3.12.0 实测错误尝试能被 `--final` 记作交付；旧归档保留，不能当作新值协议的证据。调度完整不代表交互质量；录入者可能选择不足以覆盖要求的断言，仍需独立任务与真实评审。

[ADR 0120](decisions/0120-virtual-material-streams.md) 在 v3.13.0 为虚拟几何光栅页增加可选 UV1、顶点色和切线，补齐透明裁切，修复材质槽移动后的旧索引。版本 1 文件不补造缺省属性。版本 2 仍不包含原始光追源、任意自定义属性、透明混合和阴影贴图投射；简化层级未专门优化扩展属性误差。体积、页数和压力随项目数据变化，未据小型回归推断规模上限。

[ADR 0121](decisions/0121-reference-isolation.md) 在 v3.13.1 隔离 reference 与光栅页池，修复切换时丢设置、重新入画漏绘及全零 RGBA 被当作缺色。多容器仅适用于有完整内存源的 reference；并未消除光追源的内存成本或让光栅支持多容器。顶点色的黑色验证不代表支持顶点 alpha 驱动透明度。异步在途切换、跨设备与大规模仍缺专项测量。

[ADR 0122](decisions/0122-trial-review-pair.md) 的静帧交接不能自动验证画面内身份线索、图片使用许可、独立评审身份、项目可操作性、完整依赖环境或费用。随机顺序和像素保真不是盲评结果。[ADR 0131](decisions/0131-trial-review-results.md) 只核验交接和配对算术，不能识别同一人使用多个代号、未提交或被移走的答卷、整套证据被替换；跨编码环境字节不同时拒绝核验。尚未获得新路线外部陌生任务或真人判断。

[ADR 0123](decisions/0123-recorded-pipeline-lifetime.md) 在 v3.14.1 修复已录制计算与绘制因同帧释放管线而漏执行。旧版夹具即使跳过全部六条命令，D3D12 验证错误与存活对象也均为零，因此不能以这两个字段单独证明 GPU 工作完成。热重载并发、跨设备以及真实窗口的 HDR 呈现没有独立专项验证。

[ADR 0124](decisions/0124-gpu-command-evidence.md) 在 v3.14.2 阻止已检测到图形命令失败的运行记为交付。旧版本没有此计数；未检测到命令错误不等于验证所有 shader 和扩展内部逻辑。缺少实机多设备覆盖和外部独立交付审查。

[ADR 0125](decisions/0125-gltf-vertex-colors.md) 在 v3.15.0 从导入到蒙皮、形态、虚拟重烘焙保留 glTF 顶点 RGB。顶点 alpha 保留为数据但不参与内置透明度；不支持稀疏颜色、额外颜色集或自行把形变变成虚拟动画几何。局部已知色与位移校验不覆盖所有组合材质、多人场景或独立整图。外部依赖的缓存身份仍依赖名称、大小与时间。

### v3.15.1 · 本地模型依赖（ADR 0126）

缓存命中也要读取外部内容；未覆盖远程依赖、并发改写时的快照一致性或缓存载荷完整性。失败重载保留旧监听，尚未监听仅在失败版本中出现的新路径。两种容器的直接重载回归不代表所有编辑器的文件事件都能送达。

### v3.15.2 · 烘焙报告（ADR 0127）

能识别本地 NBK1 前缀、报告结构及载荷长度的部分异常；等长二进制损坏、内容语义错误、并发写入和已发行档案不由本地重建解决。两轮 Dev 增量链接曾报 LNK1235，原样重建通过，尚未定位。

### v3.16.0 · 顶点透明覆盖（ADR 0128）

已测普通与虚拟网格裁切、普通透明混合、普通网格投射阴影和镜面候选。未解决虚拟网格独立投射光栅阴影、虚拟网格排序混合、光追纹理自动 LOD、半精度量化在临界阈值的差异或透明材质内部的体传输。覆盖率不等于叶片或玻璃的光学透射率。

### v3.16.1 · 半精度与气体网格（ADR 0129）

解析吸收层检查的是可玩模式透视相机的气体效果，不是 reference 的异质介质传输。未覆盖真实烟火、多重散射、正交相机、体积交叠与多设备极限。静态上传按需创建一个标量体，模拟后暂停仍保留求解状态；显存不足不改网格。半精度舍入修正不消除量化。

### v3.17.0 · 虚拟完整源的前向和太阳投影（ADR 0130）

有源容器可投射级联阴影并绘制透明层；不是从磁盘簇页复原源几何。透明按实例而非逐片元排序；混合面自身的光栅阴影仍按普通投影材质规则，不积分多层透光。完整源上传可能昂贵，未测大规模动态成本。仅开启 raster 的普通簇页不保证进入所有局部光、反射及全局光照射线。

### v3.18.1 · 着色器参数布局（ADR 0132）

修复的是 D3D12 的 b0 参数块，不改变结构化缓冲、顶点数据或纹理格式。窄矩阵需要可核对的单一显式结构体布局和原生 16 位支持，未覆盖全部类型、隐式全局或多维数组，无法核对时拒绝编译。旧录制需要重录，不提供替换新版可执行程序后直接复用旧包的保证。

### v3.19.0 · 局部非均匀雾与路径累积（ADR 0133）

三维网格是密度快照，不是动态燃烧、温度辐射、稀疏流送或逐体素相函数。每个缓冲的表与所有网格总计最多 2²⁴ 个 float4，超限报错。全局上界对稀疏高峰可能效率很低。游戏雾仍是透视相机近似，不按所有入射段做局部消光。Mitsuba 小型对照只验证无色吸收帧均值，不验证实景细节、所有散射及焦散。累积更新修复覆盖已追踪输入，不保证引擎可得知项目绕开版本通知的原地修改。

### v3.19.1 · 焦散与游戏逐像素雾场（ADR 0134）

只移除了离线光子按 1% 吞吐量提前终止的偏差。光子图仍受有限投射体与局部光预算、法线桶、格边、有限步数、定点量化和溢出影响，满表会损失能量。亮度比回归不是外部光斑逐像素校准。游戏逐像素步进仍需透视和有效射线结构，不替代完整光传输，也未解决透明层各自深度的逐像素雾、所有局部光入射消光或游戏动态重投影误差。实际设备的极限未测。

### v3.20.0 · 发行副本复验（ADR 0135）

只验证项目明确选择的输入、末帧与断言。不自动枚举所有玩法、录制所有渲染变体、检测视觉完成度或跨设备适配。无窗口运行不能覆盖依赖窗口的后端。游戏包、旧缓存及项目外依赖的完整同源性没有认证；SHA-256 用于定位本次输入与输出，不证明身份、独立性或首次交付。

### v3.20.1 · 可玩气体积分（ADR 0136）

已覆盖偏心与旋转正交相机、有限接收深度、透视薄雾与高光深、同质发光层。稠密模拟仍用有限体素、半精度状态、经验火色、简化天空光和五点太阳自阴影；不等于光谱燃烧、任意相交介质、完整多重散射或离线烟火传输。原 v3.16.1 未测正交的记录保留。源表按需增长，未测大规模极限。

### v3.21.0 · 入射光与局部雾（ADR 0137）

可玩体素与逐像素诊断都计入局部消光；独立数值证据限于单次散射、侧向太阳和三种吸收布局。软边及密度网格积分有步长误差，体素有半精度与切片误差，面积灯用中心近似，环境项未做逐方向遮挡。高度雾对太阳仍用有限远近似。逐像素缺加速结构时走体素、非透视镜头跳过游戏雾的问题仍待处理。未证明任意多重散射、跨介质混合或大规模动态场景正确。

### v3.22.0 · 正交与空画面（ADR 0138）

上条提到的游戏雾缺口已有针对性修复。空场景实测先前整个 `renderer.effects` 都未执行，并非能正常得到体素雾。逐像素现在使用空加速结构或明确报错。测试覆盖标准偏心正交、平移、旋转、近裁面、偏移透视、透明层体素雾和场景清空恢复；未验证任意斜投影、负深度物体、正交级联阴影或逐像素透明层介质。64 位硬件环境的其他型号、无 DXR 真机与大规模移动稳定性仍需验证。

## v3.23.0 发行证据边界

[ADR 0139](decisions/0139-package-evidence-and-destinations.md) 在同机无开发工具路径的副本保留逐次日志、回放、截图与发行文件清单。它不等于另一台机器或独立作品评测。暂未实现事务式打包，写入失败可能留下不完整输出，旧发行目录中的额外文件仍会随重建删除。清单只覆盖发行文件，无法证明驱动、系统与运行期间全部输入稳定，既有照片级整图与陌生首轮缺口不变。
