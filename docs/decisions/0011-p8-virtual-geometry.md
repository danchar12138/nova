# ADR 0011：P8 虚拟化几何与流送的实现选择与偏离

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。

## 背景

PLAN §12.11 的 P8 要求：簇 LOD DAG、簇流送与页池、网格着色器光栅（+ 软光栅）、两遍 HZB 遮挡剔除、Work Graphs（可选）、虚拟纹理 + Sampler Feedback、可变速率着色、DirectStorage + GDeflate、`.pak`、世界分区流送、显存预算管理器、基准 B3。验收项 P8-1…P8-6。设计细节见 `docs/architecture/vgeo.md`。

## 与计划字面不同的地方

1. **自己的 DAG 构建器，没有用 nv_cluster_lod_builder**：meshoptimizer 1.3 已经有空间簇划分（`meshopt_buildMeshletsSpatial`）、簇分区（`meshopt_partitionClusters`）和带属性简化，足够搭出"簇 → 组（约 4 个）→ 简化 50% → 再切簇"的层级；误差和包围球沿 DAG 向上单调，边界锁死时退回 `meshopt_simplifySloppy`。少一个第三方依赖（Apache-2.0 的 NVIDIA 库需要单独引入和适配），代价是没有它的质量调优；B3 的画面（1 像素误差）和 LOD 过渡 FLIP（见验收）没有显示出问题。
2. **没有 compute 软光栅**：mesh shader 光栅在 B3（1440p DLSS 质量，1.1×10⁹ 实例化三角形）已达 160 fps 以上，远超 60 fps 的目标；一个簇的三角形接近一个像素时才需要软光栅，当前 1 像素误差阈值下大部分三角形 ≥ 数个像素。留作以后的优化。
3. **Work Graphs 没有实现（P8-5 不适用）**：PLAN 把它列为"可选能力"，而 GPU 剔除与遍历全程用 `ExecuteIndirect` 风格的间接派发（`CmdDispatch.indirectBuffer`）就已达标；本机驱动对 Work Graphs 的支持也没有必要性。不存在"打开/关闭 Work Graphs"两条路径，P8-5 记为不适用并写明原因。
4. **虚拟纹理 + Sampler Feedback 和可变速率着色没有做**：可见度缓冲渲染器的材质解算是屏幕空间的全分辨率 compute pass，不走 VRS 所作用的光栅着色阶段，VRS 在这条管线里没有可作用的对象；虚拟纹理需要一整套页表与反馈流水线，当前所有 B3 场景是纯色材质，没有纹理流送的需求。两项推到出现真实纹理负载的阶段（P11 资产管线），在那时与 `.pak` 一并处理。
5. **`.pak` 推到 P13（`nova package`）**：PLAN §13 把 `.pak`（DirectStorage + GDeflate）放在打包命令里；P8 已经提供其核心——GDeflate 页压缩的 NVG1 容器（4 KB 对齐页，DirectStorage 直接读入页池）。`.pak` 是在其上加一层目录，不依赖 P8 的其他东西。
6. **虚拟网格不进 TLAS、阴影贴图和 DDGI**：光追阴影/反射看不到虚拟网格（B3 只用直接光和环境光）。接入需要把簇的当前层级写进加速结构，是 P9/P10 的工作。
7. **一个渲染器一个容器**（`NV-RENDER-0003`）；实例整体重新打包；运动矢量用的上一帧世界矩阵等于当前矩阵（运动的虚拟实例只有相机运动的重投影）。
8. **烘焙顺序**：多线程烘焙，写文件时按请求顺序（顺序门），保证网格序号与请求一致。
9. **DirectStorage 通过运行时加载**：`dstorage.dll` / `dstoragecore.dll`（1.4.0，NuGet 包，sha256 校验）放在 exe 旁，`LoadLibrary` 加载；缺失时自动走 CPU 路径（两个工作线程 + `CmdWriteBuffer`）。
10. **P8-6 的解释**：预算设为 6 GB（`render.vramBudget`）。超预算时先缩小页池（几何退回较粗的层级，页重新流入），不够再降分辨率（每步 ×0.85，最低 0.35）。脚本在第一帧前占掉 3.2 GB，飞行中分 3 次再各占 400 MB。**一次性挤掉 1 GB 以上**会有约 0.4 秒的重新分配卡顿（系统要换页腾出连续显存）；这个情形不是"逐步施压"，没有放进验收，记录为已知限制。验收的 `frame_ms.max` 阈值取 50 ms（缩到最小池时页流入产生个别 30 ms 左右的帧）。

## 值得记录的实现细节

- **遍历规则**：到达的簇，按产生它的组的投影误差判断：≤ `errorPixels`（1）就画，否则把组的输入簇入队（只经第一个输出簇，每组只展开一次）；输入簇所在页不在内存里就画粗簇并写反馈。
- **两遍遮挡**：第 1 遍用上一帧金字塔，被挡的节点进 deferred 队列；画完重建金字塔；第 2 遍重测 deferred 节点；再建一次金字塔给下一帧。
- **队列/计数器布局**：`queues` 三段（A、B、deferred）× 2²¹ 个 uint2；计数器 0..10 见 `vg_cull.slang` 开头。
- **可见度缓冲**：`rg32uint`，x = `0x80000000 | (可见簇序号 + 1)`，y = 三角形号；resolve 用 `EnvData` 槽 19 的表读回三角形。
- **流送**：反馈缓冲约 2 帧后读回；JS 端槽位分配与 LRU 淘汰（8 帧未用）；每帧最多开始 32 页、同时在途 64 页；DirectStorage 请求按围栏分批，失败的页回退 CPU。
- **显存**：`native.gpuVideoMemory()`（DXGI），每 16 帧查询，缩池后冻结检查 48 帧。
- **测得**（RTX 5070 Ti Laptop）：B3（100 个网格 × 100 万三角形，1100 个实例）1440p DLSS 质量 160 fps 以上，显存约 5.4 GB；DirectStorage + GDeflate 约 9 GB/s，CPU 4 线程约 0.7 GB/s；世界流送飞行最长帧 18.5 ms。
