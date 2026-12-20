# 场景（engine/scene）

## 现状

`engine/scene` 在 1.0 里是**保留的接缝，没有 C++ 实现**。PLAN 设想的原生 EnTT 场景存储没有做：场景是 TypeScript 的 Three.js 风格对象树，每帧由渲染器收集成 GPU 可读的数据（理由见 `docs/decisions/0018-p15-release.md`）。

## 实际的场景在哪里

| 内容 | 位置 |
|---|---|
| 对象树、变换、相机、灯光、网格、材质、纹理、几何 | `lib/nova/scene/*.ts`（`Object3D`、`Mesh`、`Material`、`OpenPBRMaterial` 等） |
| 每帧收集：实例表、材质表、灯光表、TLAS 输入 | `lib/nova/render/gpuscene.ts` |
| 世界分区（大世界的分块与流送） | `lib/nova/scene/worldpartition.ts` |
| 虚拟化几何实例 | `lib/nova/scene/virtualmesh.ts` 与 `engine/render` 的原生部分（`vgeo.md`） |
| 场景观测（`nova ctl scene.dump` / `scene.query`，状态哈希） | `lib/nova/debug.ts` |

## 几何与顶点色

- `BufferGeometry`（Three.js 同名方法）：`translate`、`scale`（非均匀缩放时法线按逆转置修正）、`applyMatrix4`、`applyQuaternion`、`rotateX/Y/Z`（原地改位置、法线、切线）、`center`、`toNonIndexed`、`computeVertexNormals/Tangents`。改了顶点后包围盒清空、`version` 加一，渲染器重新上传。`Box3.setFromObject`、`Object3D.getObjectByProperty` 也有。测试：`tests/projects/lib-tests/tests/geometry.test.ts`。
- **顶点色**：几何 `color` 属性为线性 RGB 或 RGBA，支持 Float32Array、归一化的 Uint8Array 或 Uint16Array。`Material.vertexColors`（标志 4）让 RGB 乘到基础色或无光照颜色上。独立的 `Material.vertexAlpha`（标志 512）让 alpha 参与透明裁切与混合；两者默认关闭。缺失颜色按白色，三分量颜色的 alpha 为 1。修改开关后设 `needsUpdate = true`。普通可编辑几何变更数组后重新 `setAttribute` 或递增 `geometry.version`。
- **存储与变体**：普通 64 字节顶点的末尾两字各存两个 half。全零位代表缺色，透明黑用负零区分。导入蒙皮、形态变形和带颜色流的虚拟网格支持颜色。标准管线通过 `BUILTIN_MATERIAL_DEFINES` 选择 `NOVA_VERTEX_ALPHA`，项目自定义管线可选择同一变体，不使用时保留旧的双参数 `matPassesCutout`。详见 [ADR 0128](../decisions/0128-vertex-coverage.md)。

- 可编辑几何颜色、调色 LUT 和体积上传共享 `nova/math/half` 的 `packFiniteHalf`。有限输入以最接近、平局取偶方式转为 binary16，保留次正规数，溢出饱和到 ±65504。`packFiniteHalf(1)` 返回位型 `0x3c00`，不是数值 1。与虚拟几何浮点流在极靠近裁切阈值处仍可能不同。

## 性能

B5（1 万个 TS 驱动的对象 + 5 万个刚体）在 P6 验收：游戏线程 ≤ 8 ms。批量变换更新在 TS 里按脏标记进行，没有成为瓶颈，所以没有搬到 C++。
