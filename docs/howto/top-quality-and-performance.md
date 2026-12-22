# 检查实际画质与成本

项目自行决定场景内容、渲染路径、输出分辨率和预算。工具应暴露实际执行结果，参数存在或输出一张图片不能证明质量。

## 可复核工作流

1. 从项目要求提取可测条件，保留用户原话。记录显式选择的模式、分辨率、曝光、采样、降噪和后处理参数。
2. 用 `nova inspect`、`nova ctl graph.get` 与 `nova ctl perf.get` 读取实际状态。用 `Renderer.graphicsSnapshot()` 对照请求与执行参数。
3. 静态空间问题使用引擎内部截图、GPU 像素或场景线性读回。动态问题使用项目输入回放、连续帧和 `nova record`，音频需单独检查混音与时间对齐。
4. 做单变量配对测量，保留预热、首帧、稳态、最坏帧和资源成本。每组设置独立登记，不自动降档，不用性能提升替代画面正确性。
5. 用项目声明的限值判断结果。局部断言、整图指标、独立试玩和真实硬件观感分别记录，不能互相替代。

`nova review` 提供诊断与测量，未声明预算时不会按自设 FPS 判断失败。源码静态清单只记录输入，不能确认实际后端或替代 GPU 测量。参考器的 [适用范围](../known-gaps.md) 必须随结果公开。

接口见 [渲染架构](../architecture/render.md)、[后处理](../architecture/post.md)、[GPU 排障](gpu-device-removed-and-validation.md)、[录像](record-video-mp4.md) 与 [首轮证据](trial-evidence.md)。
