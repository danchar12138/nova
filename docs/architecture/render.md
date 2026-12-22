# 渲染执行与观测

实现入口为 `lib/nova/render/renderer.ts`，着色器位于 `lib/shaders/nova/`，原生 GPU 与后端在 `engine/gpu/`、`engine/render/`。项目选择相机、灯光、材质、场景和输出，不附带内容配方。

## 执行路径

`raster`、`hybrid`、`pt`、`reference` 有不同的可见性、传输和累积路径。后三种需要 DXR，无法满足明确请求时抛错。自研 TAA 与外部上采样后端按请求选择，外部后端不可用时不得回显请求为已执行。

普通网格、实例与虚拟几何形成可见性与实例数据，材质解算后进入透明、介质和项目后处理，再做曝光、色调映射与 UI 合成。具体 pass 取决于场景和模式，用 `nova ctl graph.get` 读取本次顺序与耗时，不以静态文档顺序替代执行证据。

场景输入会影响着色器编译变体。无发丝、无眼睛、无虚拟纹理等变体可裁掉相应代码。仍需测量寄存器、编译和派发成本，不能宣称未使用能力一律零成本。

## 质量与分辨率

固定质量由项目设置。动态分辨率需显式预算，Reference 保持原生采样分辨率。报告实际 renderWidth、renderHeight 与输出尺寸。内存压力不会授权隐式改变视觉设置。效果开关和算法名必须对应实际执行，非法选项应在状态变动前失败。

色调映射支持 none、linear、reinhard、cineon、aces、aces2、agx 和 neutral。不存在 Custom 的假支持。`toneMappingExposure` 在映射前作用，具体 SDR 与 HDR 行为见 [后处理](post.md)。

## 观测与验证

- `Renderer.graphicsSnapshot()` 给出已提交帧、实际模式、色调映射、尺寸与成本。
- `Renderer.sceneSnapshot()`、`inspectPixel()` 和 `inspectMaterials()` 关联实际对象、材质与像素。
- `readRadiance` 读取曝光前线性参考辐亮度，显示截图不可代替该值。
- `tests/projects/render/tests/exact-graphics.test.ts` 验证显式配置和算子回读。材质、UV、透明覆盖、形变、参考传输有各自的技术测试。

没有命令错误不能证明 shader 内部逻辑正确。数值范围、射线代理、介质、透明、时域和真实硬件的 [已知限制](../known-gaps.md) 仍有效。工程验收不授予整景或独立创作通过结论。
