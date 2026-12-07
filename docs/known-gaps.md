# 已知缺口登记（对照 PLAN 与 ADR）

状态截至 v1.0.1（2026-12-07）。这里把所有 ADR 里"推迟/不做/未验证"的条目重新过了一遍，对照当前代码核实它现在是哪一种情况。PLAN 正文冻结，所以缺口不改计划书，只在这里登记；决定做某一项时再写 ADR。

状态含义：**开放**＝没做、可以做；**有意不做**＝ADR 选了替代方案，不会再做；**需要外部条件**＝这台机器验证不了；**已完成**＝ADR 当时推迟、后来做了（ADR 正文是历史记录，不改，以这里为准）。

## 已完成（ADR 里写着推迟，实际已经做了）

| 条目 | 来源 | 现状 |
|---|---|---|
| HZB 两遍遮挡剔除、网格着色器光栅 | ADR 0007 推迟 | P8 做了（ADR 0011） |
| `.pak` 档案 | ADR 0011 推到 P13 | P14 做了（zlib 的 NPK1，ADR 0017） |
| mp4 录像 | ADR 0018 第 4 条 | 1.0.1 做了（Media Foundation，ADR 0019） |
| 打包版 `input=` 回放 | ADR 0018 已知问题 3 | 1.0.1 修了 |
| 虚拟网格不进光追 | ADR 0011 第 6 条 | 光追模式用 `VirtualMesh.rayProxy()` 的粗代理（ADR 0013）；只对烘焙过的容器完整有效 |

## 开放（可以做，按价值排序）

| 缺口 | 来源 | 影响 | 代价 |
|---|---|---|---|
| 未追踪植被在默认光追阴影路径下投不出太阳阴影 | ADR 0019 | 真实的画面缺陷（植被没有影子） | 要给核心光照加阴影遍；影响帧率预算与多个黄金图 |
| UI 文字输入（输入框）在真实窗口里收不到文字 | ADR 0009 第 5 条 | 事件链已接好（SDL 文本事件 → 输入事件 → `lib/nova/ui.ts` → `uiText`），回放能送文字；但全仓没有调用 `SDL_StartTextInput`，SDL3 默认不发文本事件（`third_party/sdl/docs/README-migration.md`）。需要一个脚本可调用的开关，按需开启（开启会让按键事件被输入法吞掉，不能默认开） | 小 |
| 场景 JSON 读写、预制件 | ADR 0007 推到 P6，至今没做 | 编辑器工作流、AI 存取场景 | 中等；`Scene` 在 TS 里，需要序列化约定 |
| BC7 纹理压缩 | ADR 0007 | 显存与带宽 | 中等；要烘焙编码器，改资产格式版本 |
| 虚拟纹理 + Sampler Feedback、可变速率着色 | ADR 0011 第 4 条 | 大纹理场景的显存；目前没有真实纹理负载需求 | 大 |
| ACES 2.0 色调映射 | ADR 0007 第 4 条 | 默认是 ACES（Hill 拟合）；色彩更准 | 小，但会重生成全部黄金图 |
| 栅格模式分簇灯光 | ADR 0007、0019 | 光栅模式下大量灯的开销 | 中等 |
| 自定义材质只走前向遍 | ADR 0019 | 自定义 Slang 材质不能进可见性缓冲路径 | 中等 |
| 透明物体、粒子、虚拟几何体实例的运动矢量 | ADR 0019 | 这些物体在 DLSS/TAA 下有拖影 | 中等 |
| 混合模式 B2 相机 c 的 FLIP 0.113（单机位超 0.10，均值通过） | ADR 0012 第 8 条 | 窄峡谷里 DDGI 漏光 | 中等 |
| SHaRC 与 NRC（辐射缓存）、ReSTIR GI/PT | ADR 0012、0013 | 路径追踪的间接光在反弹数小时偏暗 | 大 |
| NRD SIGMA（阴影降噪） | ADR 0012 第 4 条 | NRD 路径的阴影半影比 DLSS-RR 软 | 中等 |
| BLAS 压缩（RTXMU） | ADR 0012 第 6 条 | 显存 | 小到中等；多一个依赖 |
| 布娃娃（Jolt）、`DetourTileCache`、音频总线与混响区 | ADR 0014、0009、0019 | 玩法能力 | 各中等 |
| 资产热重载（只有 `reload what=assets` 重跑脚本） | ADR 0019 | 迭代速度 | 中等 |
| glTF `dispersion` 与扩展贴图；`KHR_texture_transform` 非 180° 旋转 | ADR 0019 | 材质导入完整度 | 小 |
| 站立转身没有踏步（腿会拧）；全身 IK 按人形比例写死 | ADR 0014 第 8、11 条 | 角色质量 | 中等 |
| 八面体 impostor、网格粒子、带状拖尾 | ADR 0015 | 植被远景、特效 | 中等 |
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
