# 项目骨架、动画与形变

项目显式提供网格、关节、绑定、动画及接触定义。`Skeleton` 和 `Animator` 负责采样、混合与变换。`Animator.setIk` 求解项目指定的链，`socketPosition` 读取挂点。项目负责目标、极向、相位、接触切换和坐标空间；没有默认身体结构、控制器或演出。

- `MotionDatabase` 由项目选择 `feet` 和接触判据。`PhysicalAnimation` 接收 `Animator` 与 `JointSpring[]`。项目提供步态参数，求解器不决定角色行为。
- `Cloth` 由项目提供约束和材质。`Hair` 需要 `strands` 折线、`guideCount`、`radius` 与 `material`，可传碰撞投影 `project`。求解和 LOD 只作用于输入，不生成头皮或发型。
- `SkinMaterial` 需要基础色与次表面色，`HairMaterial` 需要基础色，`EyeMaterial` 需要贴图和虹膜深度、半径。单位与限制见 [API](../api/index.md)。

技术测试分别检查权重、绕序、克隆、约束及 GPU 顶点与法线。带动作的项目还要比较连续帧中的运动方向、接触点偏差和事件时刻；数值测试不能替代观看。
