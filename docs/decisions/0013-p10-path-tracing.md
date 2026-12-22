# ADR 0013：P10 实时路径追踪的实现选择与偏离

> 历史版本记录。作品、旧工具和资源入口已撤销；现行边界见 [ADR 0165](0165-creation-boundary.md)。

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。

## 背景

PLAN §12.13 的 P10 要求：实时 PT 模式（ReSTIR PT / ReSTIR GI + ReSTIR DI）、NRC（可选，SHaRC 回退）、DLSS RR、多帧生成、RTX Mega Geometry（可选，代理 LOD BLAS 回退）、DXR 1.2 OMM 与 SER（可选）、光源 BVH、参考路径追踪器与实时 PT 共用 BSDF 和采样代码。验收项 P10-1…P10-5。设计见 `docs/architecture/render.md` 的"实时路径追踪"一节。

## 与计划字面不同的地方

1. **实时 PT 是"混合管线 + 共用的多次反弹路径"，不是 ReSTIR PT / ReSTIR GI 的移植**：可见度缓冲给出第一个表面；漫反射瓣和镜面瓣各追踪一条路径（`ptDiffuse` / `ptSpecular`，每个顶点对太阳和局部灯做下一事件估计，Russian roulette），信号交给与混合模式相同的降噪（RR 或 NRD）；静止时累积到参考。ReSTIR DI（P9 的格网版）仍处理 `LightCloud` 和自发光网格，但只在第一个表面上。**没有 ReSTIR GI/PT 的空间-时间路径复用**：B2 的 PT 在 DLSS 性能档 1440p 已有 95 fps（目标 30），画质目标（静止累积 FLIP ≤ 0.08）达到，所以没有投入复用的复杂度；代价是动态场景中间接光的噪声完全靠降噪器处理，发光面板在二次顶点只靠 BSDF 采样撞上（噪声较大）。这是计划交付物里"未完成"的一项，如实记录。
2. **没有 NRC，也没有 SHaRC**（P9 的 ADR 0012 把 SHaRC 推到这里）：路径在最大反弹数（默认 3）处截断，不补缓存。NRC 是可选能力；SHaRC 回退没有实现，所以反弹数小时间接光偏暗（白炉测试用的是无限反弹的收敛，见下）。
3. **没有 RTX Mega Geometry（NVAPI）；代理 LOD BLAS 回退只做了一半**：`VirtualMesh.rayProxy()` 给每个虚拟网格一个约 8192 个三角形的代理，只对用 `VirtualGeometry.bake` 烘焙的程序化容器有效（用烘焙时的种类/种子重新生成粗糙版）；`VirtualGeometry.open` 打开的任意容器没有代理（需要从 DAG 的某一层切出三角形，没有做）。代理只出现在光线里（`Mesh.rayOnly`），光栅仍画完整的簇层级，所以代理与簇之间有几何差（自阴影可能出现在粗糙边缘）。B3 PT：107 fps（目标 20）。
4. **没有 DXR 1.2 的 OMM 与 SER**：两者是可选能力，本机驱动/Agility SDK 组合没有验证过；实时 PT 在没有它们时已达标。
5. **没有光源 BVH**：ReSTIR DI 的相机居中格网（ADR 0012）已经给 10 万盏灯提供了有界的候选集；二次顶点只对 `LightData` 的灯做 NEE（≤ 8 盏有阴影射线，更多时随机取一盏）。
6. **参考路径追踪器与实时 PT 共用代码做到了；"支持全部材质"没有做**：`ptcore.slang` 提供 `ptSampleBsdf`/`ptPath`，`pathtrace.slang`（参考）和 `resolve.slang`（实时）都只调它们；材质仍是 P4 的子集（金属-粗糙度 PBR + 发光 + alpha 测试），没有透射/折射/涂层的路径追踪。
7. **P10-2 的判定口径**：PT 静止累积 256 帧（`renderer.pt.bounces` 默认 3，参考用 8；两者的差异就是截断的间接光）后与 B2 参考图比较：机位 a 0.046、b 0.047、c 0.060，**每个机位都 ≤ 0.08**（不像 P9-2 需要取平均）。无头、NRD 路径（累积后降噪不参与）。
8. **P10-3 的验证方式**：代码审查式的静态检查（`pathtrace.slang` 与 `resolve.slang` 导入 `nova.ptcore`，BSDF 采样函数只在 `ptcore.slang` 里定义，另外两处没有 `sampleGgxVndf`/`cosineHemisphere`）加白炉测试 旧用例 scenes/furnace（四个球：粗糙电介质、纯漫反射、粗糙金属 F0=1、光滑金属；均匀天空 L=1）：两种模式下每个球的像素值都等于背景（206，±1），参考与实时 PT 相差 < 0.3%。
9. **P10-4 不适用**：NRC、Mega Geometry、OMM、SER 都没有实现，所以不存在"关闭后再比较"的两条路径；PT 在没有它们的情况下运行的黄金图（示例 34）是唯一路径的证据。性能差异无从记录。
10. **P10-5**：`renderer.mode` 的设置器原有 raster/hybrid/reference 的资源切换（P9 起），P10 加入 pt；验收脚本经 ctl 在运行中循环切换 20 次（调试层开启），要求零验证错误、零存活对象。
11. **多帧生成**：P5 的 DLSS-G 在 PT 模式下直接可用，B2 PT + 4 倍多帧生成（DLSS 性能档 1440p + RR）显示帧率 220 fps、渲染帧率 55 fps（目标 ≥ 100 显示）。

## 测量（RTX 5070 Ti Laptop，窗口 + DLSS 性能档，1440p）

- B2 PT：渲染帧率 95 fps（GPU p95 11.8 ms，pass 里 upscale 3.2、resolve 2.3、visibility 2.0、gi 1.1 ms）；加 4 倍多帧生成：渲染 55 fps、显示 220 fps。
- B3 PT（虚拟网格代理在 TLAS 中）：107 fps，显存 5.7 GB。
- 静止累积 vs 参考：见第 7 条。

## 值得记录的实现细节

- **累积键**：相机的视图/投影矩阵（不含抖动）、灯、环境、场景版本、反弹数；变了就重置求和。`accumulateAfter`（48）帧之前显示降噪图像，之后显示平均（降噪被跳过）。
- **bounces 的含义**：第一个表面之后的路径顶点数（`ptPath` 的 `maxBounces` = bounces − 1）。
- **火花限制**：实时路径按天空亮度的 40 倍截断单个样本（与混合模式一致），参考追踪器按 `maxRadiance`（曝光后 32）截断；两者在白炉里都不触发。
