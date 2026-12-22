# ADR 0021：虚拟几何体与粒子的运动矢量、带状拖尾、网格粒子

> 历史版本记录。作品、旧工具和资源入口已撤销；现行边界见 [ADR 0165](0165-creation-boundary.md)。

状态：已决定（AI 作为项目开发者，ADR 0001/0004）。

## 背景

ADR 0011 第 7 条和 ADR 0019 列出：虚拟几何体实例的"上一帧世界矩阵"等于当前矩阵，运动的实例在 DLSS/TAA 下拖影；粒子是屏幕空间效果，画进场景色之后像素的运动矢量仍是背后表面的，快速粒子同样拖影。ADR 0015 推迟了带状拖尾和网格粒子。

## 决定

1. **虚拟网格实例的上一帧矩阵**：`VirtualGeometrySystem.packInstances` 为每个 `VirtualMesh` 保留上一次打包时每个实例的世界矩阵（`lastWorlds`），打包时作为 `InstanceData.prevWorld`。实例缓冲只在签名变化时重新打包，所以有实例在动时，下一帧即使签名没变也要多打包一次（`moving` 标志），让上一帧矩阵追上当前矩阵，运动矢量才回到零。新出现的实例、实例数变了的网格没有历史，上一帧 = 当前。不需要改着色器：`resolve`/`surface.slang` 本来就读 `inst.prevWorld`。验证：固定相机下匀速移动的 `VirtualMesh` 与普通网格的 `debug=motion` 颜色一致，停下后两者都回到灰（零运动）；`upscaler=dlss` 正常出图。
2. **粒子与拖尾写运动矢量，而不是给 DLSS 打"粒子提示"缓冲**。Streamline 有 `kBufferTypeBiasCurrentColorHint`、`kBufferTypeParticleHint` 等标记（`sl_core_types.h`），但 `sl_dlss.h` 没有说明 DLSS 超分用不用它们，`streamline.cpp` 当前只标记深度、运动、颜色，加提示要改渲染器的 `nativePass` 参数和 C++，而且这台机器没法确认模型是否使用。写运动矢量对 TAA、DLSS、FSR 同样有效，不依赖具体升采样器：每个粒子（和拖尾点）累加按光学深度加权的运动（`motionAccum`，每像素 3 个 int），解析时按粒子占像素的份额把 `ctx.motion` 向粒子的运动混合，份额取"不透明度 `1 − exp(−T)`"和"粒子光亮占总亮度比例"的较大者（暗背景上的亮火花也算火花）。自定义渲染阶段不写 `motionAccum` 时行为不变。
3. **`RibbonTrails` / `RibbonTrail`**（`fx/trails.ts`、`trail_render.slang`）：CPU 保存点、GPU 在屏幕空间光栅，复用粒子的累加缓冲与解析。一个 `RibbonTrails` 是一个 `PostEffect`（一次全屏解析），可以管几十条带，所以弹道、刀光这种多实例用法不会线性增加全屏开销。线段分界面取过接头、垂直于平均切线的平面，避免加性混合下接头处的亮珠。没有做两点式（剑身两边各一个点）的带，头部是平头；跨越近裁剪面的线段整段跳过。
4. **网格粒子**是 `ParticleSystem` 的选项 `mesh`，而不是 `InstancedMesh` 加 CPU 模拟：`InstancedMesh` 没有逐实例颜色，上一帧矩阵等于当前矩阵（运动矢量同样缺），改它要动 `renderer.ts`、`gpuscene.ts`、`surface.slang`；而粒子池已经在 GPU 上（发射、力、碰撞、深度碰撞都可以复用）。所以写了一个 compute 软件光栅（`particle_mesh.slang`）：32 位原子的两遍可见度（`InterlockedMax` 写 1/视深度的位模式，再重跑一遍让赢家着色并写自己的运动矢量），不需要 64 位原子。代价：不透明、不投影也不接收阴影、不写深度缓冲（DLSS 看到的深度仍是背后的表面，运动矢量是对的）、每个粒子最多 512 个三角形。
5. **着色器参数块变化**：`ParticleParams` 新增 `motionAccum`、`motion`、`mesh`，`ParticleSettings` 新增 `meshInfo`（100 个 float）。自定义阶段（示例 37 的三个）不受影响。`particle_render.slang` 的 `resolve` 现在经 `particlesplat.slang` 的 `particleResolve`；加性（光学深度趋近 0）时直接取辐射之和。

6. **站立转身踏步**（ADR 0014 第 11 条）：`FootLock` 记下每只脚落地时的朝向；两脚都着地且某只脚的朝向差超过 `stepAngle`（0.45 rad）时，那只脚在 `stepTime`（0.22 s）里从原位摆到当前动画脚的位置（抬高 9 cm）再钉住，两脚轮流；`CharacterController` 在站立（速度 < 0.3 m/s）时把转身速度限制在 `standingTurnRate`（2.2 rad/s，选项），让脚跟得上。原地转 180°（输入 (0, −0.06)）：6 步，着地脚的最大扭转 0.95 rad（原来整个 3.1 rad）；行走的脚滑动测试（< 2 cm）通过且 36 号示例黄金图 FLIP 0.0047（阈值 0.03）。行走中的转弯没有改（只在两脚都着地时触发）。新测试 旧用例 36-character/tests/locomotion.test.ts。

## 黄金图

没有重新生成任何已有黄金图的意图。示例 37 的粒子画面不变（运动矢量只影响 TAA/DLSS 的历史权重；FLIP 数值见交付报告）。新增示例 47 的黄金图。

## 没做的

- DLSS 的 bias-current-color / 透明度提示（见第 2 条）；
- 两点式带状拖尾、拖尾的 GPU 端点构建；
- 网格粒子写深度、投影、半透明；
- 行走中转弯的踏步、不同比例骨架的腿 IK（`FootLock` 仍按人形比例写死）。
