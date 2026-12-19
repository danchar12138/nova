# 透射材质的体积吸收

从 v2.6.0 起，reference、路径追踪、反射、光子和 forward 的材质吸收共用 Beer-Lambert 计算，低透射率和零透射率不再被人为抬高。题材、尺度和材质参数由项目选择。

```ts
const material = new MeshPhysicalMaterial({
    transmission: 1,
    attenuationColor: new Color(1e-6, 0.5, 0),
    attenuationDistance: 1, // 世界米制
});
```

attenuationColor 是光传播 attenuationDistance 米后的线性 RGB 透射比例。传播长度为 L 时，每个通道的透射率为 color^(L/attenuationDistance)。零通道在正长度下完全吸收，零长度仍透射一。Infinity 参考距离保留禁用吸收的行为。

运行时修改已使用的材质后，按 Material 的接口契约设置 needsUpdate=true。最高画质测量可使用 renderer.reference.readRadiance，避免显示侧曝光与精度影响。

公开 shader 模块 nova.pbr 提供 volumeAbsorption 和 volumeTransmittance，输入距离使用米，消光系数使用 1/m。可运行用例在 tests/projects/p7-render/tests/reference-absorption.test.ts 和 absorption-shared.test.ts，GPU 探针在 shaders/absorption-probe.slang。开发复验使用 python tools/verify_volume_absorption.py --output build/quality/自定新目录。

六个解析图像测量局部吸收，四模式烟测检查实际运行，不能由这些结果推断全图照片级或材质模型已经全面校准。CPU 与 GPU 均有浮点范围限制，嵌套介质、色散和完整介质阴影仍需单独验证。


## reference 的直连光段

v2.7.0 起，reference 把当前封闭介质带入直接光采样，位于同一介质中的有限光源连接会吸收，并排除被介质占据的空气。cameraMedium 仍需要使用封闭体的同一材质，仅支持单个当前介质。

可运行解析用例在 tests/projects/p7-render/tests/reference-medium-direct.test.ts，复验命令为 python tools/verify_medium_direct.py --output build/quality/自定新目录。测试使用封闭体内 2 m 光源连接与 0.25 m 相机段，解析颜色为 color^2.25。

此修正目前位于 reference 编译期变体，其他可玩模式没有自动切换。跨折射边界、嵌套介质和无限环境连接尚未由本项覆盖，不能用同介质内部的局部测试代替这些条件的验证。
