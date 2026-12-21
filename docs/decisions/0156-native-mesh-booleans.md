# ADR 0156：用 Manifold 提供封闭网格布尔

2026-12-21，采纳，v3.40.0。落实 [ADR 0154](0154-ai-native-procedural-geometry.md) 的高风险算法隔离与 [ADR 0155](0155-editable-solids.md) 的渲染／碰撞快照。

## 决策

在 `EditableMesh` 增加 `boolean(other, operation)`。公共脚本入口仅接受 Nova 实体和 `union`、`subtract`、`intersect` 三种操作。引擎从锁定的 Manifold v3.5.5 MIT 源码构建静态库，不依赖 Blender、单独安装的软件、运行时下载或在线服务。

输入由 `EditableMesh` 的共享顶点、闭合三角索引和面号构成，双精度传给 `MeshGL64`。Manifold 验证其可构造性并计算操作。结果转回 Nova 顶点与三角索引，同时保存每个输出三角形对应的输入网格与输入面号。Nova 的渲染快照、静态碰撞及 TS 公共接口不暴露 Manifold 类型。

不合并或修改两个输入。结果的 `sourceMesh`、`sourceFaceId` 属性供项目重新应用材质。当前将每个布尔输出三角形表示为一个可编辑面，保障结果能继续参与 Nova 快照与编辑 API，同时面数和编辑成本可能高于合并平面区域的网格。后续优化须保留属性和碰撞一致性，并由实际网格工作负载证明收益。

## 边界与验证

输入需为有限、闭合且 Manifold 可接受的三角网格。无效输入和构造／运算错误分别返回 Nova 几何错误；不尝试将开口或非流形网格静默修复为实体。交点附近、共面相切、细薄特征、极端尺度、空结果、长链重复布尔、平滑属性、规模和内存尚需扩展专项测量，不宣称对任意输入稳健。

v3.40.0 的回归覆盖重叠盒解析体积、七种相对平移下三种布尔、闭合三角碰撞、来源属性，以及仓库外可玩三关游戏和无编译器 Shipping 回放。详见 [procgen 测试](../../tests/projects/p13-procgen/tests/solid.test.ts)、[Manifold 依赖速查](../third-party/manifold.md)和[程序化几何用法](../architecture/procgen.md#可编辑实体与碰撞)。


## Follow-up validation - 2026-12-21

The v3.40.0 working tree gained additional `p13-procgen` regression coverage without runtime changes. Union, intersection, and empty subtraction for coincident operands, plus all three operations for face-, edge-, and corner-touching operands, preserved analytic volume and closed topology. Overlapping boxes at 0.01x, 1x, and 100x preserved normalized analytic volume for all three operations. Subtracting a 36-hole cutter from a larger solid preserved the expected volume and passed the closed-mesh check. The Nova test runner reported about 30 ms for this fixture on this machine. This timing is diagnostic and is not a cross-machine performance claim. `p13-procgen` passed 25/25.

These checks do not cover extreme absolute coordinates, long repeated-operation chains, arbitrary production meshes, memory limits, open or non-manifold inputs, or an independent geometry-kernel comparison. The historical full-frame understory image failure is unaffected and remains unresolved.
