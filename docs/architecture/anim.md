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
- **蒙皮在 GPU**：`SkinnedMesh.updateSkin` 在渲染前跑一个 compute pass（`skin.slang`），每个网格写出变形后的顶点缓冲（原始 `ByteAddressBuffer`，不能带 `stride`）；顶点布局 16 个 float，无顶点色时关节索引和权重按原始位存在第 14、15 个槽里。v3.15 起有色网格用编译期 `NOVA_SKIN_COLORS` 变体保留颜色字，蒙皮时从分离的 8 字节输入取关节和权重。绑定姿态和索引借用当前渲染器的共享几何，不再用独立弱引用缓存额外拷贝绑定姿态；关节矩阵和变形输出随 `DeformedGeometry.dispose()` 一起释放。渲染器检查 `gpuGeometry` 来使用变形后的缓冲。
- **glTF**：`GLTFLoader` 读取骨架、动画、蒙皮和 morph target，`build()`/`instantiate()` 生成场景。测试用的角色由 `tools/gen_test_character.py` 生成。
- **运动矢量**：蒙皮/变形网格的运动矢量包含形变本身。`DeformedGeometry` 除了 `deformed`（64 字节/顶点）还有 `prevPositions`（上一帧的变形位置，每顶点一个 float4，16 字节，是 `deformed` 的四分之一）；蒙皮 pass 在覆盖 `deformed` 之前把里面旧的位置写进 `prevPositions`（`skin.slang` 的 `prevMode`：1 = 拷贝旧位置，0 = 写本帧位置，2 = 不动）。`packInstance` 把它的堆索引放进 `InstanceData.prevVertexBuffer`（没有则 `kInvalid`），`surface.slang` 的 `evalSurface`（光栅 resolve 和混合/路径追踪的 G-buffer 共用）用三角形三个顶点的上一帧位置按同一组重心坐标插值，再乘 `prevWorld` 和 `prevViewProj`；`kInvalid` 时退回原公式（`prevWorld` × 当前位置）。第一次蒙皮、隔了几帧才再次蒙皮（被剔除/不可见）、同一帧第二次蒙皮（多个渲染器）、`updateInterval > 1` 的网格（两次蒙皮之间缓冲不变）都不产生形变运动：上一帧位置取成本帧位置，等价于旧公式。额外开销：每个蒙皮网格一个 16 字节/顶点的缓冲，蒙皮 pass 每顶点多读 12 字节、多写 16 字节，加一次一线程的 touch 派发。
- **已知限制**：透明物体（前向 pass）和粒子仍不写运动矢量（蒙皮的透明网格因此没有形变运动，只有 `prevWorld` 的运动）；骨骼混合树/状态机没有内置，用 `play`/`setLayer` 的组合，状态逻辑写在游戏里。
- **调试**：`DebugView.skeleton(animator, matrix)` 画骨架线。
