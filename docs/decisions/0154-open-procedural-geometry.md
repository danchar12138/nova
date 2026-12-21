# ADR 0154：以开放几何内核推进程序化创造

2026-12-21，采纳为第 5 项下一阶段实施方向；本 ADR 记录路线决策，不代表相关能力已实现或通过验收。对应[唯一计划 §4](../roadmap-look.md#4-唯一开发顺序)。

## 背景

Nova 已有 `BufferGeometry`、挤出、旋转成型、放样、管道、L-System、网格合并，以及 SDF 布尔和规则网格 Surface Nets。它们能构造不少基础形状，但缺少贯穿局部编辑、拓扑检查、修复和多种交付表示的通用工作流。AI 因而要手写大量网格细节，或退回简单拼接。

目标是降低模型从意图到复杂几何的实现成本，同时保留代码所有权、可检查性、可替换实现和自由创作。新增算子只解决通用几何问题，不内置题材资产，不把任一建模风格设成默认要求。

## 路线比较

| 路线 | 优点 | 主要代价 | 决策 |
|---|---|---|---|
| 仅扩展 SDF／体素 | 表达和融合有机形状方便，算子组合直接 | 精确硬表面、尖锐特征、UV 与局部拓扑编辑需要另建流程；均匀采样成本随分辨率快速增长 | 保留并增强，作为一种几何表示，不作为唯一内核 |
| 从零实现完整 CAD／网格内核 | 对拓扑、边界表示与精确操作拥有最大控制 | 范围巨大，健壮布尔、修复和数值边界很难快速闭合，首个可用成果容易被推迟 | 不以完整 CAD 内核为前置目标 |
| 强制外部建模软件或单一内核 | 可较快借用成熟功能，专业流程丰富 | 增加安装、版本、授权、分发及跨平台负担，AI 工作流依赖外部工具状态 | 不作为基础引擎依赖；Blender 先以独立后台进程适配器验证，后端仍可选 |
| 开放原生表示与可替换算法的混合路线 | 可尽快串起建模、检查和引擎交付；保留 SDF 优势并逐项引入稳健算法 | 需要明确定义表示转换、属性保留和容差语义 | **采用** |

## Blender 源码继承与架构借鉴

“直接把 Blender 核心程序化建模代码继承进 Nova”要区分整套 fork、挑选源码移植、独立实现同类算法、外部进程调用四种方式。Blender 官方资料显示，`Mesh` 是偏高性能的数组化表示，`BMesh` 是支持局部拓扑修改的非流形边界表示；Geometry Nodes 另有 geometry set、字段求值和节点图系统。这说明 Blender 的能力不是一块可直接嵌入的建模库，而是多套数据结构、算子和求值机制协作的系统。
Correction from the official API documentation: BMesh is designed as a largely standalone module, with mathutils as its main dependency. This makes a scoped BMesh port materially more feasible than embedding Geometry Nodes. It still requires a separate build, attribute-compatibility, upstream-maintenance, and license review.

| 方式 | 可以得到什么 | 主要风险与成本 | 对 Nova 的判断 |
|---|---|---|---|
| Full Blender fork or linking internal systems | Broad access to editing operators and procedural features | Source licensing varies by file. Integration has substantial distribution and maintenance implications | Not recommended for Nova core without explicit product and licensing review |
| Scoped BMesh port or Geometry Nodes source reuse | BMesh may provide reusable topology operations. Geometry Nodes offers a broader field and graph system | BMesh still needs build, mathutils, attribute, compatibility, maintenance, and license review. Geometry Nodes has a larger integration scope | Prototype BMesh separately. Do not port Geometry Nodes now |
| 参考 Blender 结构和公开算法，由 Nova 独立实现 | 可针对 AI 代码工作流与 `BufferGeometry` 设计简洁公共 API，保留 Nova 许可和运行时边界 | 需自己实现并验证拓扑不变量、失败恢复、属性传递和数值鲁棒性 | **推荐作为引擎核心路线**。借鉴 Mesh／BMesh 分层思想，不照搬 Blender 的数据块和 GUI／节点系统 |
| 无头 Blender 独立进程与 glTF 交换 | 立即使用完整 Blender 建模能力，适合生成资产、建立对照夹具和探索工作流 | 需要外部安装，API 脚本发布有许可要求，跨进程导出需要检查属性与材质保真 | **保留为可选适配器**，用于近期生产与比较，不替代 Nova 原生 API |

Blender 官方说明其主体采用 GPL；其 FAQ 也区分了独立外部程序与使用 Blender Python API 的脚本。Nova 的子进程启动器没有链接 Blender 源码或调用 `bpy`，而用户脚本若会对外发布，应自行选择 GPL 兼容的许可。导出的模型／图像属于使用者创作成果的规则也应按实际素材内容与许可逐项核实；此记录不是法律意见。
License note: Blender source defaults to GPL-2.0-or-later, while some files use more permissive terms and official binaries use GPL-3.0-or-later. Review the exact files and distribution model before copying or linking code. Blender guidance for published bpy scripts should also be checked against the intended release model.

推荐的数据结构借鉴是双表示，而不是把 BMesh 原样搬过来：Nova 保留当前面向 GPU 的 `BufferGeometry` 作为提交／渲染表示；另设计项目拥有、可序列化的编辑拓扑表示，用顶点、边、面和面角属性支持局部操作。编辑结果通过明确转换生成三角化后的渲染几何，并验证 UV、法线、切线、材质分区和自定义属性。首期 API 用可组合 TypeScript／C++ 操作表达，Geometry Nodes 式惰性字段图以后按真实性能和复用证据决定，不预设必须复制节点编辑器。

## 实施顺序

1. **先定义可检查的几何边界。** 盘点现有 API 和数据流，明确输入单位、坐标、索引、属性、失败诊断与确定性要求。验证现有 BufferGeometry、曲线截面、网格生成、虚拟几何、碰撞和光追路径之间的最短连接。
2. **先交付低层数但能纵向使用的通用能力。** 基于实际缺口补充参数曲线／曲面、任意截面扫掠与局部网格操作。通过一个临时通用模型夹具检验拓扑、法线、材质和属性是否可观察、可修改、可导出。首批操作由证据排序，不预设必须一次实现完整 Bézier、B-Spline、NURBS 或所有倒角类型。
3. **扩展网格诊断与稳健操作。** 先报告边界、退化面、重复点、法线和连通分量，再按需要增加修复、挤出、壳体、倒角及布尔。区分合法开放曲面与意外破损，不自动替创作者闭合或改形。
4. **保留并升级隐式几何。** 在现有 SDF 基础上评估自适应提取和锐边保留，测量网格质量、误差、耗时及内存。通过表示转换把 SDF 与显式网格组合，不能用一种表示替代所有问题。
5. **贯通资产生产与观察。** 按实际项目需要增加 UV、切线、烘焙、简化、LOD、碰撞或光追代理能力。每个阶段核对属性与材质边界的保留情况，并提供程序化诊断结果和可视化证据。
6. **以 Blender 后台进程先打通可选后端路径。** `nova blender <script.py> --project <项目> --out <目录>` 执行项目拥有的 Python 脚本，提供项目／输出路径并验证输出 glTF；后续由现有 `nova cook` 烘焙。它是开发端进程适配，不链接或捆绑 Blender，也不进入发行游戏。当前工作环境的 Blender 环境变量指向不存在文件，故命令契约与工具测试已完成，实际 Blender 启动、GLB 导出及烘焙尚未验证。具体可用性、版本、许可证、平台和维护风险在可运行 Blender 的环境复验；基础项目不安装 Blender 仍能开发和运行。其他后端等实际瓶颈出现后再评估。

## 验收原则

- API 以可组合操作和可读项目代码为主，不要求 GUI 或固定节点图。
- 几何正确性使用解析形状、拓扑不变量和独立实现对照。网格布尔与拓扑修复失败必须保留为失败，不能由渲染截图替代。
- 视觉观察使用项目自选的视角与材质；技术可视化帮助定位问题，不规定作品应当长什么样。
- 每项性能结果注明尺寸、精度、算法、硬件和容差；不隐式降低精度或模型质量。
- 输出几何是项目数据。引擎生成的中间缓存不取代可修改源码和明确的导出结果。

## 与多模态验收的关系

几何诊断与多模态证据共同服务自主迭代，但分别定义。几何报告提供拓扑、属性和表示级事实；图像／视频／音频及统一时间线提供运行中的可观察结果。录像存在并不代表含有声音或时间同步正确。后续第 1、2、4 项按真实缺口补齐音频捕获、声画时间戳、事件对齐及证据包，并将各自声明与实际产物逐项核验。创作质量评价保持开放，不作为工程门禁。

## 路线更新条件

每轮根据 Nova 自身缺口和未修改的真实项目副本调整阶段顺序。若一个小型通用项目不能从程序参数一路产出可诊断、可渲染、可运行的模型，先打通该链路；不为罗列算子而建设功能清单，也不要求所有几何方向完成后才处理多模态验收。
