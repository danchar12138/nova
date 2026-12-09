# ADR 0032：虚拟纹理、地形 GPU 虚拟纹理与烘焙位移（Q9）

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。对应 `docs/roadmap-quality.md` 的 Q9。显存、GPU 时间、位移 FLIP、快速飞行的 pop-in 达标；静止机位的 FLIP 对常驻 BC7 没有全部达到 0.02（见"未达标的项"）。

## 背景

- ADR 0011 第 4 条把"虚拟纹理 + Sampler Feedback"推迟：当时没有真实纹理负载。200 张 4096² 的 PBR 材质（颜色、法线、ORM 共 600 张贴图，BC7/BC5 常驻约 12.8 GB）不可能常驻，只能分页。
- 地形的颜色是每个块一张 128² 的 CPU 纹理，分辨率固定、和视距无关。
- 虚拟几何（P8）可以画千万级三角形，但没有一个把高度图/函数"位移"成真几何的入口。

## 度量先行

- `bench/scenes/q-vt`：长走廊，200 张材质（每张 3 张 4096² 贴图，共用 16 套烘焙文件，每个材质有自己的纹理对象、页表项和池页），视角 near（2 texel/像素）、close（1 texel/像素）、far（所有 mip，掠射墙）、floor（各向异性）、fly（飞行 14 m/s）。同一场景用 `res` 标志换成完全常驻的 BC7/BC5 纹理当参照。`python tools/nova_tools/vt_suite.py`。
- `bench/scenes/q-vt-terrain`：地形 GPU 虚拟纹理对每块 CPU 纹理（`chunks`）。
- `bench/scenes/q-displace`：位移的墙（4×3 m，起伏 0.3 m），虚拟网格对稠密普通网格（`dense`）、对参考追踪器、对未位移的墙（`flat`，对照）。`python tools/nova_tools/displace_suite.py`。

## 决定

### 1. 软件虚拟纹理，自己的反馈 pass（不用 D3D12 Sampler Feedback）

- 物理池：一张方形页池纹理，页 144×144（128 + 每边 8 texel 边框，各向异性 8 够用）。页表是 `ByteAddressBuffer`，表项 = 格号 | 常驻级别 << 24，没常驻的页的表项指向最近的常驻粗祖先，最粗的分页级别钉住，最后 64² 的 7 级 mip 尾部永远常驻。所以没有黑块：最坏是更粗的 mip。
- 材质槽 `0xC0000000 | 纹理号`，`sampler[slot]` = 页表的堆索引；着色器按硬件规则算 LOD（各向异性比率、`ceil`），在 1 级池上 `SampleGrad`，相邻两级手动三线性；sRGB 在过滤后转线性。`surface.slang`、`forward.slang`、`rtscene.slang` 各一个最小的 VT 分支。
- 反馈：`vt_feedback.slang` 在可见度缓冲之后每 4×4 像素取 1 个，重建三角形和 uv 导数，把需要的页标进缓冲，`vt_compact.slang` 收成列表，`GpuBuffer.read` 异步读回（约 3 帧后到）。**没有用 D3D12 Sampler Feedback**：NVRHI 没有暴露 feedback map，我们的 VT 也没有"每张纹理一个 D3D12 资源"可以绑；自己的 pass 与着色器的页表采样共用同一份 uv 导数，而且 DX12 之外也能跑。代价是每 4×4 像素才采一次（细于 4 像素的几何可能漏页，`feedbackStep=1` 精确）。
- 三个系统：`shared`（BC7：颜色、ORM，`poolMB` 的 2/3）、`normals`（BC5：法线，1/3）、`generated`（RGBA8，页由 GPU 现算，地形用）。每个有自己的池、页表、反馈缓冲和加载器。法线用 BC5 烘焙：BC7 编码的法线对常驻参照的 FLIP 差得多（这是早期静止 FLIP 偏高的真正原因；排除了 sRGB 过滤顺序、各向异性 16 对 8、mip 生成）。
- 流送：持久的"想要的页"队列（粗到细），每帧 ≤ `maxLoadsPerFrame`（128）个；LRU 淘汰 `evictAfterFrames`（24）帧没用的页；后端 DirectStorage（texture region 请求写进 `TextureUsage.Streaming` 的池纹理）或 CPU（3 线程 + 暂存纹理 + 区域拷贝）。
- **页来自 BC7 烘焙**：容器 NVT1 版本 3（`engine/asset/include/nova/asset/vtex.h`）：每页 36 块行 × 768 B 行距 = 27648 B。**行距必须 256 B 对齐**（DirectStorage 和 D3D12 的拷贝都要求）；第一版用 576 B 紧排，每行错位，画面是横向条纹。烘焙多线程，整个 mip 链每级整张编码再切页，页边框来自整级编码后的相邻块（相邻页边界连续）。

### 2. 地形 GPU 虚拟纹理

`Terrain({ virtualTexture: true })`：整块地形一张虚拟纹理（texel 数 = 2 的幂 ≥ 地形边长 × 4，上限 32768；4 km 地形 16384²），页由 `terrain_vt.slang`（`terrainColor` 的 Slang 移植，同一个整数哈希噪声，高度 = 4 m 高度图缓冲 + 细节噪声）在 `generated` 系统里现算，一页一个 144² 的 compute dispatch，同一帧映射。块的 uv 是世界坐标，所有块共用一个贴图对象。默认关，`40-terrain` 的黄金图不变。

### 3. 位移烘焙进虚拟几何

`displaceGeometry` 与 `VirtualGeometry.bakeDisplaced`（`lib/nova/scene/displace.ts`）：边长自适应细分（共享边取同一个中点，无裂缝，每个三角形 1/2/3 条边被分，≤ 24 轮，`maxTriangles` 封顶 800 万），沿平滑法线按高度函数或高度图（双线性，可平铺）位移，uv 接缝处重合顶点共用法线和，然后交给 `VirtualGeometry.bakeMeshes`。运行时没有曲面细分，细节程度由 `maxEdge` 决定，三角形数由虚拟几何的簇 LOD 在屏幕上收敛。位移网格在参考追踪器里是完整三角形（ADR 0031 的 `referenceMesh()`），所以参考追踪器画的就是位移后的真几何。

## 数据

1280×720，光栅，DirectStorage，RTX 本机；FLIP 是虚拟纹理对常驻 BC7/BC5 同一场景。

### q-vt（200 张材质 × 3 张 4096²，1.4 GB 烘焙文件）

| 机位 | FLIP | GPU 差（ms） | 显存 常驻 → VT |
|---|---|---|---|
| near | 0.0322 | +0.36 | 2473 → 1449 MB |
| close | 0.0350 | +0.41 | |
| far | 0.0120 | +0.67 | |
| floor | 0.0116 | +0.59 | |

- **显存**：纹理系统（BC7/BC5 池 + 页表 + 反馈缓冲）实测 `stats.memoryMB` 约 150 MB（`poolMB` 默认 192 是上限，池按 2/3、1/3 分），在选定的 300 MB 预算内；它与场景里有多少张纹理无关。进程显存常驻参照 2473 MB、VT 1449 MB：差值 1.0 GB 是常驻参照里 16 套共享贴图的 BC7/BC5（含 mip）；参照让 200 个材质共享这 16 套贴图，而 VT 的 200 个材质每个有自己的纹理对象，若 600 张都常驻要 12.8 GB（200×3×21.3 MB 的推算，放不进显存，所以没有这样的参照）。
- **GPU**：+0.36 到 +0.67 ms，满足 ≤ 1 ms。
- **静止 FLIP**：far/floor 0.012 达标；near/close 0.032–0.035，**没有达到 0.02**。做过一次有边界的诊断（`bench/scenes/q-vt` 的 `res`/`raw` 标志、near 机位，FLIP 对象见括号）：
  - 对照与 VT 用同一份数据：程序化图像、`buildMipChainRgba8`/`buildMipChainNormalRgba8`、`bcEncodeLevel` 质量 1 都是同一套代码；唯一的区别是 VT 的页（边框、36 块行）。常驻 BC7/BC5 对未压缩常驻（`raw`）本身就是 0.017：目标 0.02 离 BC 编码噪声底线只差 0.003，VT 对 `raw` 是 0.038。
  - 分项（VT 对常驻 BC，near）：只有颜色贴图 0.0068；颜色 + ORM 0.0093；颜色 + 法线 0.0160；全开 0.032（光照对法线和粗糙度的非线性放大）。颜色和 ORM 的采样没有问题，差异几乎全在法线贴图。
  - 各向异性不是主因：两边都关各向异性全开 0.0275（开着 0.032）；VT 各向异性 4/8 结果相同（场景的各向异性比 ≤ 4），常驻 4/8/16 也相同。sRGB 过滤顺序不是原因（两边都设线性，0.036）。
  - 采样器的区别：带法线时 VT 比硬件锐 27%（拉普拉斯能量 16.6 对 13.0，平均亮度低 1.1/255）。给 VT 的 LOD 加 0.5 的偏置（新设置 `lodBias`）后锐度对上了（13.5 对 13.0），但 FLIP 只从 0.032 降到 0.030，far/floor 反而升到 0.0135/0.0137，所以默认 0；剩下的是对不上的结构性差异（法线与粗糙度的组合），在 1280×720 的限制内没有找到可消除的原因。
  - 归类：**未达标，原因已部分查清**——颜色/ORM 的采样与硬件等价（0.007–0.009），法线的软件各向异性/三线性与硬件采样核有不可复现的差别；替代度量：颜色贴图单独 0.0068（达标）、飞行中与静止近景 FLIP 相同（0.031 对 0.032）。
- **快速飞行**（14 m/s，走廊内每帧都有新页）：只靠尾部的像素份额 `none` = 0（从不出黑块、从不退到 64²）；比需要的级别粗的像素份额 `coarse` 均值 0.67–0.69（相机前进时，每个像素想要的级别每几帧就变一次，几乎永远有一级在路上），飞行途中画面对常驻参照的 FLIP 是 0.031–0.032，和静止近景相同，**飞行带来的额外误差在 FLIP 里可以忽略**；停下后 26（`maxLoadsPerFrame` 192）到 38（48）帧（0.4–0.6 s）内 `coarse + none` 降到 0.1% 以下，稳定后 FLIP 0.011；GPU p99 5.6 ms，帧间隔最大 150 ms 是 DirectStorage 初始化/首次读取的一次性尖峰（不在稳态里重复）。默认 `maxLoadsPerFrame` 因此从 48 提到 128。

### 地形

`q-vt-terrain`，4 km 地形，16384² 的虚拟纹理（0.25 m/texel），1280×720 光栅，稳态（200 帧）：

| 机位 | GPU p50 chunks → VT | 进程显存 chunks → VT | FLIP VT 对 chunks |
|---|---|---|---|
| ground（眼高 2 m，268 块） | 3.28 → 3.17 ms | 858 → 916 MB | 0.091 |
| hill（40 m 高） | 3.60 → 3.81 ms | 845 → 901 MB | 0.026 |
| fly（40 m/s 低飞） | 4.06 → 4.14 ms（p99 6.45 → 6.75） | 900 → 950 MB | |

- 稳态 GPU 差 -0.1 到 +0.2 ms，显存 +56 到 +58 MB（`generated` 系统的池 64 MB 的实占，`stats.memoryMB` 65.2）。CPU：地形每块 CPU 纹理的游戏脚本时间（ground，p50）4.97 ms 降到 0.67 ms（fly 4.27 → 0.63）；渲染线程的"cpu_ms"从 0.46 涨到 3.4，但常驻参照（q-vt near-res）的同一个指标也是 3.3 ms：这是等 GPU 的时间（GPU 受限的帧），不是额外工作。
- GPU 页和 CPU 规则：逐页平均绝对差 0.02–0.03/255（最粗一级一页最大 51，在不连续处）：Slang 移植与 TS `terrainColor` 一致。FLIP 对 chunks 不是精度指标：两者的颜色规则相同，但每块 CPU 纹理只有 128² 的分辨率，VT 是 0.25 m/texel，近景（ground）的差别在细节的分辨率，远景（hill）0.026。
- 页数收敛：ground 常驻 289 页，`coarse` 0、`none` 0。

### 位移（q-displace，墙 4×3 m，起伏 0.3 m，`maxEdge` 20 mm）

| 机位 | 虚拟网格 vs 稠密网格（光栅） | 同，参考追踪器 | 未位移的墙 vs 稠密（对照） |
|---|---|---|---|
| face（3 m） | **0.0136** | 0.0 | 0.217 |
| edge（掠射） | **0.0176** | 0.0 | 0.055 |

- 虚拟几何默认 `errorPixels = 1` 时 face 是 0.0647（>0.05）：1 像素的简化误差把 4 mm 一个像素的起伏简化掉了。`errorPixels = 0.25` 达标，示例 50 用这个值。
- 参考追踪器里虚拟网格和稠密网格是同样的三角形，所以 FLIP 恰好是 0（追踪器确定性）；有意义的是光栅一行。光栅的虚拟网格对参考追踪器的稠密网格 0.084/0.051，稠密网格对参考 0.086/0.055：差别来自渲染模式（光栅没有光线阴影），位移带来的差别不到 0.003/0.005。

## 未达标的项

- 静止 near/close FLIP 0.032–0.035 > 0.02：见上的分项诊断，法线贴图的软件采样与硬件采样核不等价，加 LOD 偏置也只到 0.030；其余机位和飞行全部达标。
- 反馈每 4×4 像素采样：细于 4 像素的几何可能漏页（已在 vtex.md 和 howto 说明）。

## 后果

- 新 API：`VirtualTextureSet`/`VirtualTexture`（`scene/virtualtexture.ts`）、`VirtualTextureGenerator`、`Terrain({ virtualTexture })`、`displaceGeometry`、`VirtualGeometry.bakeDisplaced`、`residentMaterial`；容器 NVT1 版本 3；着色器 `vtex.slang`、`vt_feedback.slang`、`vt_compact.slang`、`terrain_vt.slang`。
- 全部是选用的：没有虚拟纹理的项目没有任何开销，所有黄金图不变（`40-terrain` 的 `virtualTexture` 默认关）。
- 新示例 `examples/50-virtual-textures`；设计文档 `docs/architecture/vtex.md`；howto `docs/howto/virtual-textures.md`。

**对账（2026-12-08，最终状态）**：静止对常驻 BC7 的 FLIP near 0.0322 → 0.0267、close 0.0350 → 0.0291、far 0.0109、floor 0.0104（仍高于 0.02 的两项原因同上），GPU 差 +0.30/+0.06/+0.02/+0.38 ms，显存 2466 → 1443 MB，飞行 none 0、`recover` 26 帧、飞行 FLIP 0.0266。位移套件的 0.0136/0.0176 是 `errorPixels = 0.25`（`displace_suite.py --err 25`）的值；套件原来的默认 `--err 0` 用渲染器默认的 1 像素，face 为 0.0518（Hill 色调映射 0.0647，即上文的 0.0647），不是回归，已把 `--err` 的默认值改成 25：现为 face 0.0114、edge 0.0152（Hill 下 0.0136/0.0176 精确还原）。
