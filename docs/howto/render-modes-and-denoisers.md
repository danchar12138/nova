# 渲染模式、降噪与实际执行

项目显式选择渲染路径与采样参数。使用 `nova doctor` 查询设备，用 `Renderer.graphicsSnapshot()` 核对实际状态，用 `nova ctl graph.get` 检查执行的 pass。模式名称和参数存在均不足以证明输出正确。

## 配置与运行

```powershell
python tools/nova.py run D:/work/game mode=hybrid denoiser=nrd
python tools/nova.py ctl set render.mode=pt
python tools/nova.py ctl param.list
```

`nova.json` 的 `render.mode` 接受 `raster`、`hybrid`、`pt` 和 `reference`。hybrid、pt 与 reference 需要 DXR 1.1，显式请求而设备不支持时报告 `NV-RENDER-0001`。raster 的光追阴影与反射由独立参数控制，必须检查设备能力和实际执行状态。

hybrid 与 pt 的 `denoiser=auto|nrd|rr` 中，auto 选择 NRD。rr 需要支持光线重建的设备、窗口和 DLSS，条件不足报告 `NV-RENDER-0004`。降噪器失败的运行不能用于通过证明。

## 参数边界

- `renderer.pt.bounces` 控制实时路径的反弹数。`renderer.pt.accumulate`、`accumulateAfter` 与 `ptSamples` 控制和观察静态累积，相机或场景变化会重置。
- `renderer.reflectionBounces` 控制实时光滑反射链。`renderer.radianceCache` 和 `renderer.caustics` 暴露缓存与光子图的分配、采样和历史参数，实际成本通过当前项目测量。
- `renderer.gi`、`ao`、`ssr`、`rayTracedShadows`、`rayTracedReflections` 为独立设置。reference 的输运语义单独声明，不能从实时开关推断。
- `renderer.debugView` 或 `nova ctl set render.debug=normal` 查询中间结果。未知视图名报告 `NV-CTL-0001`。
- FFT Ocean 具有独立的海面输运近似，焦散强度默认零。启用太阳透射修正需要接收面射线资源，缺失时拒绝执行。它不能替代任意水体几何的折射与光子输运。

## 输出验证

固定项目输入、相机、种子、分辨率和质量参数。通过引擎截图、连续帧或 `readRadiance` 对照项目断言，GPU 回读必须按 rowPitch 提取有效像素。性能记录来自同一条件下的 `nova bench`，不能借旧作品的帧率推断当前负载。

材质、代理、体积与 reference 的适用范围见 [渲染结构](../architecture/render.md)、[材质边界](material-support.md) 和 [已知限制](../known-gaps.md)。参考输出与离线交付见 [辐亮度与 cinema](reference-radiance-and-cinema.md)。
