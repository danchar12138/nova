# 渲染图（engine/graph）

## 现状

`engine/graph` 在 1.0 里是**保留的接缝，没有 C++ 实现**。PLAN 里设想的 C++ Render Graph 编译器（资源别名、异步计算调度、图缓存）没有做：渲染图在 TypeScript 里，和 L1 GPU API 一起工作。这是有意的取舍（所有 pass 都是脚本可见的、可替换的；理由和影响见 `docs/decisions/0018-p15-release.md`）。

## 实际的渲染图在哪里

| 内容 | 位置 |
|---|---|
| 最小渲染图（compute / raster / present / custom pass 按声明顺序执行） | `lib/nova/graph.ts`（`RenderGraph`） |
| 完整渲染器的 pass 编排（几何、阴影、AO、GI、反射、后处理、超分） | `lib/nova/render/renderer.ts` 及同目录各 pass 文件 |
| 屏障 | 由 `engine/gpu` 按每个 pass 绑定的资源状态生成（增强屏障，见 `gpu.md`） |
| pass 列表与每个 pass 的 GPU 耗时 | `nova ctl graph`、`nova ctl perf`（`lib/nova/debug.ts` 的 `registerGraph`） |

## 为什么保留这个模块

模块依赖层级（`engine/modules.json`）和 lint 规则按 PLAN 的 18 个模块建立。保留空模块使层级表保持稳定；将来需要原生的资源别名或异步计算调度时，在这里实现，脚本接口 `RenderGraph` 不变。
