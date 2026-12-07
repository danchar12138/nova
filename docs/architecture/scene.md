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
- **顶点色**：`Material.vertexColors = true`（所有材质，构造参数里写或之后 `needsUpdate = true`）+ 几何的 `color` 属性（线性 rgb，3 或 4 个分量，`Float32Array`；`Uint8Array` 按 0..1 读取；alpha 分量被忽略）。乘在基础色上（`MeshBasicMaterial` 这种不受光的材质乘在它的颜色上）。打包：`gpuscene.ts` 的 `packGeometry` 把颜色以两个 half2 写进 64 字节顶点的最后两个 float（全 0 表示没有颜色 = 白）；材质标志位 4（`kMatVertexColors`）打开时，`surface.slang`（光栅/混合的可见度缓冲）、`rtscene.slang` 的 `shadeAt`（反射、DDGI、路径追踪、参考渲染器）和 `forward.slang`（透明物体和 `SlangMaterial` 的 `MaterialInput.color`）都乘上插值后的颜色，四种渲染模式结果一致。没开标志位时着色器路径不变（黄金图不受影响）。限制：蒙皮网格（顶点由 GPU 重写）和虚拟几何没有顶点色，读出来是白色；运行时改 `color` 数组的内容后要 `geometry.version++`（或重新 `setAttribute`）。

## 性能

B5（1 万个 TS 驱动的对象 + 5 万个刚体）在 P6 验收：游戏线程 ≤ 8 ms。批量变换更新在 TS 里按脏标记进行，没有成为瓶颈，所以没有搬到 C++。
