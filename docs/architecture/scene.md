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

## 性能

B5（1 万个 TS 驱动的对象 + 5 万个刚体）在 P6 验收：游戏线程 ≤ 8 ms。批量变换更新在 TS 里按脏标记进行，没有成为瓶颈，所以没有搬到 C++。
