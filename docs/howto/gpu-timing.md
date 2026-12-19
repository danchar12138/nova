# 查询 GPU 计时与图的执行情况

`nova ctl perf.get` 返回最近完整测量帧的逐通道区间。`passes_frame` 是该 GPU 采样帧，`frame` 是控制接口响应时的模拟帧，两者可能不同。`passes_available` 为 false 时，逐通道数组为空，`passes_frame` 与 `passes_gpu_ms_sum` 为 null。整帧 GPU 计时继续独立报告。缺失数据不能按零处理。

`nova ctl graph.get` 保留图和通道的显示名称。`timing_id` 是进程内唯一的图标识，脚本重载后分配新标识。`timing_key` 标识图中的声明位置。标识是无量纲的不透明字符串，调用方不能推断其格式或持久化后跨进程复用。

每个通道的 `gpu_ms` 单位为毫秒，`timing_invocations` 是该采样帧中对应标记的执行次数。同一通道在一帧内执行多次，耗时相加，名称相同的其他通道分别记录。没有执行、无法测量、没有标识或标识归属冲突时，耗时与次数为 null。`timing_status` 说明原因。

每个图提供以下字段。

| 字段 | 含义 |
|---|---|
| `timing_available` | 当前图所有声明通道均有完整区间测量，空图为 false |
| `timing_status` | complete、partial 或 unavailable |
| `timing_frame` | 本次匹配所用的 GPU 采样帧，无完整逐通道数据时为 null |
| `gpu_ms_total` | 所有声明通道都测得时的标记区间总和，缺失任一通道时为 null |
| `gpu_ms_measured` | 当前已测得通道的区间和，没有测量时为 null |
| `gpu_ms_total_scope` | 固定为 marker_intervals，明确总和的范围 |
| `frame_gpu_ms` | 与 timing_frame 对应的整帧耗时，无法对应时为 null |

区间从一个 GPU 标记持续到下一个标记或帧结束。自定义通道执行嵌套图会插入其他标记，调用方应使用声明图与标记序列理解归属。此处没有提供包含所有嵌套工作量的函数调用耗时。最后一个区间也可能包含其后的未标记 GPU 命令。不能据此认定图内标记总和等于整帧，或用嵌套图的多个总和重复计算成本。

公共示例可直接运行于项目入口。

```ts
import { BufferUsage, RenderGraph, createBuffer, onFrame } from "nova";

const buffer = createBuffer({
    name: "measured buffer",
    size: 4,
    usage: BufferUsage.CopySrc | BufferUsage.CopyDst,
});
const first = new RenderGraph().custom("upload", () => buffer.write(new Uint32Array([1])));
const second = new RenderGraph().custom("upload", () => buffer.write(new Uint32Array([2])));
onFrame(() => {
    first.execute();
    second.execute();
    first.execute();
});
// ctl graph.get reports two upload declarations, with invocation counts 2 and 1.
```

扩展可以通过公共 `nativeService("gpu.timing.allocate", {})` 取得 `{ id: string }`。`RenderGraph` 使用该分配器建立标识。旧的无标识原生标记继续出现在 `perf.get`，不会凭相同名称被计入某个图。扩展注册的图没有有效标识时仍可查询其自有元数据，耗时保持缺失。

`nativeService("gpu.timing", {})` 保留已有的 `frame`、`gpuMs`、`resolveMs` 协议。耗时单位为毫秒，不可用耗时为 -1，缺失帧为 0。`resolveMs` 汇总所有名为 resolve 的区间，不能用于图级归属。

`hot=0` 只关闭文件变化监视。显式 `nova ctl reload what=ts` 仍执行脚本重载。命令响应确认请求已入队，重载完成以日志、状态或新的图标识为准。

开发回归使用 `python tools/verify_graph_timing.py --output build/quality/<新目录>`，并可显式指定 `--watch 1` 测试开启监视的情形。它在仓库外建立临时项目，依次测试重名、重复执行、未执行、嵌套、查询池耗尽、恢复和脚本重载，保存源码摘要与运行记录。该回归属于开发自测，没有物理画质、独立评审或帧率通过含义，不会调整档位、路径、采样或分辨率。
