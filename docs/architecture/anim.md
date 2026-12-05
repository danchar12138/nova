# 动画（engine/anim，lib/nova/anim.ts，lib/shaders/nova/skin.slang）

自研的骨骼动画运行时和 GPU 蒙皮（没有用 ozz-animation，见 ADR 0009）。示例 `examples/21-animation`，演示 `examples/24-third-person`。

```ts
const gltf = await new GLTFLoader().loadAsync("assets/character.glb");   // scene、animator、skeleton、clips
scene.add(gltf.scene);
const animator = gltf.animator!;
animator.play("walk", { fade: 0.15 });                                    // 基础层：淡入淡出
animator.setLayer("attack", "wave", { mode: "override", maskRoot: "upperArm", fade: 0.05, time: t });   // 只覆盖上臂以下
animator.setIk("arm", { ... });                                           // 两骨 IK
onFrame(() => animator.update(time.delta));
```

- **运行时（C++）**：骨架（节点层级）、采样的动画片段（平移/旋转/缩放轨道，线性与球面插值）、层：`blend`（按权重混合）、`override`（可带关节遮罩 `maskRoot`）、`additive`（叠加在基础姿势之上）；变形目标（morph）权重；两骨 IK；输出每个蒙皮的关节矩阵（`skinMatrices`）。
- **蒙皮在 GPU**：`SkinnedMesh.updateSkin` 在渲染前跑一个 compute pass（`skin.slang`），每个网格写出变形后的顶点缓冲（原始 `ByteAddressBuffer`，不能带 `stride`）；顶点布局 16 个 float，关节索引和权重按原始位存在第 14、15 个槽里。渲染器检查 `gpuGeometry` 来使用变形后的缓冲。
- **glTF**：`GLTFLoader` 读取骨架、动画、蒙皮和 morph target，`build()`/`instantiate()` 生成场景。测试用的角色由 `tools/gen_test_character.py` 生成。
- **已知限制**：变形后的网格没有运动矢量（TAA 对快速的蒙皮运动会略糊）；骨骼混合树/状态机没有内置，用 `play`/`setLayer` 的组合，状态逻辑写在游戏里。
- **调试**：`DebugView.skeleton(animator, matrix)` 画骨架线。
