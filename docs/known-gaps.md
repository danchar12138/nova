# 已知缺口登记（对照 PLAN 与 ADR）

状态截至 v1.0.1（2026-12-07）。这里把所有 ADR 里"推迟/不做/未验证"的条目重新过了一遍，对照当前代码核实它现在是哪一种情况。PLAN 正文冻结，所以缺口不改计划书，只在这里登记；决定做某一项时再写 ADR。

状态含义：**开放**＝没做、可以做；**有意不做**＝ADR 选了替代方案，不会再做；**需要外部条件**＝这台机器验证不了；**已完成**＝ADR 当时推迟、后来做了（ADR 正文是历史记录，不改，以这里为准）。

## 已完成（ADR 里写着推迟，实际已经做了）

| 条目 | 来源 | 现状 |
|---|---|---|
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
| ACES 2.0 色调映射 | ADR 0007 第 4 条 | 可选：`ACES2ToneMapping` / nova.json `toneMapping: "aces2"`，着色器里解析实现（JMh、色调曲线、色度与色域压缩，无大 LUT）；默认仍是 Hill 拟合，黄金图不变。偏离官方的地方见 post.md（只有 SDR 一档、没读到官方 CTL） |
| 雾里局部灯没有阴影、太阳光柱只到级联阴影距离；云只有太阳单次散射 | `docs/roadmap-quality.md` Q6 | 做了（ADR 0027）：雾注入用光线查询的太阳可见度（全视距）和簇列表里投影灯的每体素射线预算（时间重投影），光穿过高度雾衰减；云有多重散射倍频、天空/地面光、光晕。Q-Fog hall 0.2158 → 0.0194、shafts 0.6681 → 0.0277；云见开放表 |

| 镜面套镜面的反射（粗糙反射只一次反弹、金属在反射/GI 里是黑的） | `docs/roadmap-quality.md` Q8 | 做了（ADR 0030）：混合反射是一条镜面链（`renderer.reflectionBounces`，默认 8，重要性门限，玻璃界面链，缓存兜底），漫反射 GI 和辐射缓存的路径穿过金属，pt/参考的镜面弹跳不占反弹预算（参考已收敛）；Q-Mirror hybrid 每机位 ≤ 0.08；GPU 见开放表 |

## 开放（可以做，按价值排序）

| 缺口 | 来源 | 影响 | 代价 |
|---|---|---|---|
| 混合模式没有焦散：太阳（δ 光源）经镜子/铬球/玻璃弹到漫反射表面的光；GPU 开销在镜面占满画面的场景（Q-Mirror 机位 1440p +2.5 到 +6.3 ms，目标 +1.0） | ADR 0030（Q8） | 参考追踪器暴力收敛得到焦散，混合没有：Q-Mirror 第一版场景里这部分占墙面亮度 7–13%，`chrome` 在太阳 5 lux 时混合 FLIP 0.101；pt 靠撞上太阳盘的路径累积，噪声大。一般场景 +0.3 到 +0.9 ms；`renderer.reflectionBounces` 可降到 2–3 或 0 | 焦散：光子/光追的光源路径（大）；开销：每段一条射线加命中点着色，镜面占满画面时不可避免，可考虑半分辨率镜面链 |
| 云的光照对真值（蒙特卡洛体积路径追踪）FLIP 0.0960，目标 0.08 | ADR 0027 | 低太阳下侧向受光的云体比真值暗 15–20%，云顶偏亮偏红；倍频近似对参数调整已到极限（下降和联合搜索都停在 0.095–0.097） | 中等到大：云内光传输缓存（3D 光照网格 + 多散射传播） |
| 雾的光栅回退没有局部灯阴影（只有光线查询路径）、`FogVolume` 不带光线阴影和穿过雾的衰减、雾是单次散射 | ADR 0027 | 没有光线查询的硬件上局部灯在雾里无阴影；体积内光柱仍只有 CSM | 中等（局部灯阴影图采样 / 体积的光线查询） |
| 场景 JSON 读写、预制件 | ADR 0007 推到 P6，至今没做 | 编辑器工作流、AI 存取场景 | 中等；`Scene` 在 TS 里，需要序列化约定 |
| 虚拟纹理 + Sampler Feedback、可变速率着色 | ADR 0011 第 4 条 | 大纹理场景的显存；目前没有真实纹理负载需求 | 大 |
| 自定义材质只走前向遍 | ADR 0019、0023 | 评估过，没做：resolve 没有每材质着色入口，要给混合/PT 的命中着色也加变体，收益小（见 render.md） | 大 |
| NRC（神经辐射缓存）、ReSTIR GI/PT | ADR 0012、0013、0026 | SHaRC 式辐射缓存已做（Q1，ADR 0026）：路径不再截断，混合模式 B2 相机 c 0.098；ReSTIR GI（pt 第一顶点复用）已做（Q2，ADR 0028）但**默认关**：Q-GI pt −24%，B2 城市 pt 相机 +35%，混合里没有收益（误差是偏差），没有完整 ReSTIR PT；缓存只存漫反射、场景变化靠历史衰减 | 中等 |
| 皮肤次表面、眼睛、头发与参考的差距 | ADR 0029（Q4、Q5） | 屏幕空间 SSS（raster/hybrid）、角膜折射与焦散、Chiang 发丝 BSDF（pt 与参考共用第一顶点）已做；q-skin 对 16384 spp 参考 FLIP（raster / hybrid / pt）：face 0.088/0.090/0.073、eye 0.238/0.238/0.196、hair 0.159/0.179/0.103、profile 0.152/0.155/0.104，**raster/hybrid 都高于 0.05/0.08**；缺：发丝团 dual scattering、hybrid 里降噪友好的发丝追踪、眼睑环境遮挡、皮肤随机游走的宽剖面与薄结构透射；眼睛焦散是解析的（四种模式共用）；发丝环境积分使 hair 视图 raster +3 ms | 中等 |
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
| 真实 HDR10 显示、HDR 下的 DLSS 帧生成 | 本机显示器 HDR 关闭 |
| 真实声卡输出 | 自动化只验证日志数值与混音电平 |
| 帧生成时界面有没有重影 | 生成帧由驱动合成，引擎看不到 |
| 闭源再分发件的许可 | DLSS 模型、Agility SDK、DirectStorage 在仓库里；公开发布前必须核对（`third_party/VERSIONS.md`） |
| 干净机器上的"克隆 → fetch → build" | 参考机上验过，另一台机器没有验证过 |

## 维护规则

- 做掉一项就把它移到"已完成"，并在对应 ADR 里追加"post-1.0 更新"（沿用 ADR 0018 的写法）。
- 发现新缺口写在这里，不要只写在 ADR 里。
