# 渲染图

实际实现为 `lib/nova/graph.ts` 的 RenderGraph 与 `lib/nova/render/renderer.ts` 的 pass 编排。不存在原生 graph 占位模块。

RenderGraph 按项目声明的 compute、raster、custom 和 present pass 执行。GPU 层从绑定资源维护状态与屏障，图本身不承诺资源别名、异步计算调度或跨帧自动优化。

图中调用自定义命令时仍需遵守资源生命周期与状态契约。用 `nova ctl graph.get` 读取注册图与 pass，用性能接口读取实际提交的 GPU 计时。图存在不等于 GPU 命令已成功执行，正确性通过输出断言验证。
