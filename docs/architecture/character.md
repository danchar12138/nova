# 角色系统（P11，ADR 0014）

`lib/nova/character/`，全部是 TS 公共 API（`import { ... } from "nova"`），没有外部素材：程序化人形、运动匹配、脚锁定、全身 IK、面部、发丝头发、布料、物理动画混合。示例 `examples/36-character`，基准 B6 `bench/scenes/b6-characters`。

## 模块

| 模块 | 文件 | 要点 |
|---|---|---|
| 人形 | `humanoid.ts` | `createHumanoid(options)`：23 个关节的骨架（root、hips、spine×3、chest、neck、head、双臂 4 节、双腿 4 节）、4 块蒙皮网格（皮肤、上衣、裤子、鞋；头部带 8 个面部变形目标）、眼球、程序化步态片段（idle、walk_slow/walk/walk_fast、run、stop_walk/stop_run）。`crowd: true` 只出一个 8 边形的便宜网格。片段由"落脚计划 + 两骨腿 IK"合成：站立脚的世界位置精确不动，所以片段本身没有滑步，运动匹配才有干净的数据。 |
| 运动匹配 | `motionmatching.ts` | `MotionDatabase`（每 1/30 s 一帧的特征：双脚位置/地面速度、髋速度、未来 0.2/0.4/0.6 s 的轨迹位置和朝向，按数据库标准差归一化）、`MotionMatcher`（每 0.1 s 全库线性搜索，代价 = 加权平方距离，换片段要比继续播放便宜 20% + 0.15 才切）、`CharacterController`（输入期望速度 → 转向 → 搜索 → 用片段的根速度移动角色 → 脚锁定）。片段的根运动用 `MotionClipSource.speed(t)` / `turn(t)` 描述（片段里根不动）；换片段用 `Animator.play(..., { restart: true })` 交叉淡化；播放速度在 0.8–1.3 倍内缩放以匹配期望速度，根速度同比例缩放。 |
| 脚锁定 | `motionmatching.ts` 的 `FootLock` | 着地标注来自数据库（脚高 < 7.5 cm 且地面速度 < 0.3 m/s）；脚落地时钉在落点（世界位置），之后每帧：骨盆在钉住的脚够不着时下沉（≤ 12 cm），腿用解析两骨 IK 解在局部姿态上（`Animator.readLocal/writeLocal`），膝盖朝向保持动画里的方向。交叉淡化期间只有两个片段都标注着地的脚才锁。 |
| 全身 IK | `ik.ts` | `FullBodyIK`：`reach("hand.L" \| "hand.R" \| "foot.L" \| "foot.R", target, weight)`、`look(target)`。骨盆向够不着的目标移动（≤ 30 cm）→ 脊柱向手的目标前倾 → 四肢解析两骨 IK → 脖子和头瞄准。 |
| 面部 | `face.ts` | `FaceRig`：表情（neutral/happy/sad/angry/surprised）、视位（rest/aa/ee/oh/mm）、自动眨眼和眼跳，写 `faceMesh` 的变形权重；`humanoid.look` 控制眼球。 |
| 头发 | `hair.ts` | `Hair`：上千根发丝（三棱柱细管，`HairMaterial` 的 Marschner 式着色）+ 36 根引导发丝的 Verlet 模拟（距离约束、回弹到发型、重力、角色运动惯性、头部椭球碰撞）；模拟结果写成一个小骨架（每个粒子一个关节）的姿态，发丝用最近 3 根引导线蒙皮（GPU 蒙皮，进光追、阴影）。LOD：近处全部发丝，中距 1/4 根加粗，远处 1/16（发片）。 |
| 布料 | `cloth.ts` | `Cloth`：位置动力学（拉伸、剪切、弯曲约束，固定点，球碰撞，风），CPU 模拟；`createCape(humanoid)` 把披风钉在肩线上，和躯干、头碰撞。 |
| 物理动画混合 | `physical.ts` | `PhysicalAnimation`：关节弹簧-阻尼的旋转偏移叠在动画上（受击冲量 `hit`、角色加速度的惯性），`weight` 控制混合。**不是 Jolt 刚体布娃娃**（ADR 0014）。 |
| 材质贴图 | `proctex.ts` | 虹膜贴图、平面 uv 的眼球网格（EyeMaterial 的约定）、皮肤毛孔细节法线。 |

## 约定

- 角色朝 +z，左边是 +x（`.L` 在 +x）。模型空间的 y 向上，米。
- 每帧顺序：`controller.update(dt)`（内部：搜索 → `animator.update` → 脚锁定 → 同步 `humanoid.root` → `humanoid.update()` 摆眼睛）→ `face.update` → `hair.update(dt, camera)` → `cape.update(dt)`。自己做 IK / 物理混合时在 `animator.update` 之后、渲染之前调用（它们读写局部姿态，互相叠加）。
- `Animator.readLocal(out?)` / `writeLocal(data)`：每个节点 10 个 float32（平移 3、旋转四元数 4、缩放 3）；`writeLocal` 之后蒙皮矩阵立即失效重算。自己的 IK、惯性化、物理混合都用这一对。
- `SkinnedMesh.updateInterval` / `updatePhase`：隔几帧才蒙皮一次（远处群众半帧率），同时跳过那几帧的 BLAS refit。
- 一个骨架的蒙皮最多 256 个关节（顶点里关节序号是 8 位）；`Hair` 因此最多 40 根引导线 × 6 段。

## 限制

- 程序化人形是人偶，不是写实人：脸只有眼球、面部变形（嘴、眉、颊、眯眼）和一个头椭球；没有眼睑几何，眨眼用 `eyeSquint` 近似。真实角色用 glTF（`GLTFLoader`）加同样的 `Animator`/`Hair`/`FaceRig`（`FaceRig` 需要 `Humanoid.faceMesh`；glTF 的变形目标走 `SkinnedMesh.morphWeights`）。
- 运动匹配的数据库片段里根不动；`MotionClipSource.speed/turn` 是调用者给的。人形自带片段没有转弯片段，转向靠控制器旋转根 + 脚锁定。**站立转身踏步**（ADR 0021 第 6 条）：两脚都着地时，脚记下落地时的朝向 `pinHeading`；身体朝向离某只脚的 `pinHeading` 超过 `FootLock.stepAngle`（0.45 rad）时，扭得最多的那只脚在 `stepTime`（0.22 s）里抬起（`stepHeight` 9 cm）、从原位摆到当前动画脚的位置再钉住，两脚轮流；站立时控制器把转身速度限制在 `standingTurnRate`（2.2 rad/s）让脚跟得上。原地转 180°，着地脚的扭转最大 0.95 rad（以前是整个 3.1 rad），6 步；行走中的转弯不走这条路径（只在两脚都着地时触发）。
- 脚锁定的腿 IK 按 `createHumanoid` 的比例（大腿 0.45、小腿 0.43，骨骼静止时朝下）写死；别的骨架需要自己的解法。
- 头发没有发丝间碰撞和自阴影的特殊处理；动态网格（头发的蒙皮、布料的重建）在光追里每帧 refit / 重建 BLAS。
