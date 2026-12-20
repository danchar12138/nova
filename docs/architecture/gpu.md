# gpu：L1 GPU 层

层级 4，依赖 core、platform、rhi。代码在 `engine/gpu/`：`Gpu`（资源、管线、命令流）和 `ShaderCompiler`（Slang → DXIL）。

## 资源模型

- 所有对象用不透明 `Id`（`(代 << 32) | (槽 + 1)`，能装进 JS number）。销毁后槽复用但代数加一，过期 id 被拒绝。
- **bindless**：缓冲和纹理在一张着色器可见描述符表（`MutableSrvUavCbv`，容量 32768）里各有槽位（`ResourceInfo.srvIndex/uavIndex` 是堆内绝对下标），采样器在另一张表（容量 512）。创建表后必须 `resizeDescriptorTable`，否则写描述符会静默失败（pitfalls 9）。
- **参数块**：着色器的 `ConstantBuffer<Params> p : register(b0)` 作为 root constants（≤128 字节）传入，字段里的 `DescriptorHandle<T>` 被 Slang 降级成 `uint2 {堆下标, 0}`。更大的数据放缓冲里用句柄访问。管线的绑定布局是 [push, 资源表, 采样器表]，PSO 在创建时构建。
- 纹理格式包括块压缩的 `bc4unorm`、`bc5unorm`、`bc7unorm`、`bc7srgb`（以及 bc1/bc3）：只读，`write(数据, {mip})` 按块行距上传，`lib/nova/render/gpuscene.ts` 的 `uploadCompressed` 是用法范例（细节见 rhi.md、asset.md）。
- 纹理和缓冲创建时 `keepInitialState`；每次 dispatch/draw 声明 `reads/writes`，由 TS 库根据参数里的资源自动给出（`tex.uav` 表示读写视图），用于放屏障。

## 参数打包（TypeScript）

`lib/nova/gpu.ts` 按 Slang 反射给出的布局 JSON（`PipelineInfo.layoutJson`：`struct/array/vector/matrix/scalar/handle`，含偏移和大小）把 JS 值写进参数块：标量、向量（数组）、矩阵（按列优先的扁平数组，与 Three.js 一致）、数组、嵌套结构、资源句柄。未知字段名、长度不对、类型不对都抛 `NV-GPU-0007` 并说明字段路径。Slang 把句柄降级成 `uint2`，反射里看不出来，所以 `uint2` 字段接受资源对象。着色器热重载改变布局时，管线对象按 `gpuPipelineVersion` 重新读取布局。

v3.18.1 起（[ADR 0132](../decisions/0132-shader-parameter-layout.md)），`half` 接收 **数值**，例如 `gain: 0.5`，以 float32 为中间值按最近偶数舍入到 binary16。拒绝非有限或超出 ±65504 的值；不要把 `packFiniteHalf` 的返回值再当 `half` 传入。需要原始位型就声明整数参数，在着色器里显式解码。`int16_t`、`uint16_t` 仍写低 16 位。传给数值向量的资源对象会报错，只有 `uint2` 与反射识别的句柄可以绑定资源。

例如 `float2x3` 的两行是 `[1,3,5]` 和 `[2,4,6]` 时传 `[1,2,3,4,5,6]`，无论着色器布局是否 `row_major`。矩阵数组传每项独立的扁平数组。矩阵的主向量步长和数组元素步长均以字节存入布局，不要自行填充。16 位矩阵用显式 `ConstantBuffer<Params> p : register(b0)`；编译期核对 DXIL，如无法匹配报告 `NV-SHADER-0001`，不替换字段或改用更低精度。涉及本次布局修订的**旧着色器缓存不能混用**，更新后重新录制 `nova package`，不要用旧目录的 `--no-record`。已打包的旧程序与原包可继续配套运行。

## 帧与线程

游戏线程把命令追加到 `Gpu::recording`，帧末 `takeFrame(frame)` 取走并随 `FramePacket` 交给渲染线程；渲染线程在清屏之后、拷贝到交换链之前执行 `Gpu::execute`（`CmdPresent` 用内置 blit 管线 `lib/shaders/blit.slang` 把纹理画满场景目标）。等到 `frame - 2` 的围栏后调用 `frameCompleted`：释放已退休的槽位并完成回读（两帧延迟，`pollReadbacks` 取结果）。销毁后逻辑槽可立刻复用，代数递增；底层对象和描述符位置延迟到围栏完成才释放。`dispose()` 后不能再用旧对象录制新命令，但已录制的命令仍然有效。

v3.14.1 起，渲染线程在锁内通过 `recorded<T>` 查询已录制操作数，先找活跃槽，再按含代数的完整 ID 查退休对象，类型也必须相符。计算、图形和网格管线与资源走同一查找路径，呈现所需的纹理描述符也按此规则查找。热重载为 GPU 保活的旧管线没有可查 ID；未改热更新策略。不要把退休表用于新命令的 API 校验。

## 命令执行收据

v3.14.2 起，`gpu_command_errors` 是本进程 GPU 层记录的命令执行错误累计数。`Gpu::execute` 在找不到已录制命令需要的对象、扩展处理器未注册或呈现缺少必要采样描述符时记录；同一条命令发生错误即停止处理该命令。日志保留帧号与原始原因，退出摘要在渲染线程收尾后读取计数。它不是 D3D12 调试层的 `validation.errors`，也不是性能分析查询溢出计数。未绑定输出的非呈现路径、扩展内部没有上报的计算错误以及 shader 语义错误不在其保证范围内。

## 着色器

`ShaderCompiler` 每次编译都重新读取文件。入口点按请求编译到 DXIL（`dxcompiler.dll` + `dxil.dll` 放在 exe 旁），Slang 诊断格式 `error[E30015]: …` 后跟 ` --> 文件:行:列`，原样放进日志。管线记录依赖集合（文件及其 import）；`Gpu::shadersChanged(files)` 只重建依赖命中的管线，成功才替换（旧管线随帧退休），失败记录 `NV-SHADER-0001`（含文件和行号）并继续用旧的。网格着色器管线：`meshEntry`（可选 `amplificationEntry`）+ `pixelEntry`。

## 光线追踪与着色器宏（P7）

- `ComputePipelineDesc.defines`（字符串数组，如 `["NOVA_RT"]`）作为 `-D` 传给 Slang，同一个 `.slang` 文件可以编译出有/无光追的两个变体；`SceneAccel.supported` 为真（DXR 1.1）时渲染器才定义 `NOVA_RT`。
- 加速结构（`lib/nova/render/accel.ts`）：每个几何一个 BLAS，场景一个 TLAS；实例掩码 bit0 = 全部实例、bit1 = 投射阴影（阴影射线用掩码 2，GI/反射/参考射线用 0xff）；着色器里用 `RayQuery`（内联光线查询），没有着色器表和光追管线。
- 着色器只通过堆索引读取的资源（探针图集、Hi-Z 层级、折射模糊链）也要作为一个不使用的参数绑定一次，GPU 层才会为它做状态转换（pitfalls 46）。

## 已知限制（后续阶段处理）

- 没有顶点/索引缓冲的绘制 API（P4 的渲染层需要时加入）；`Vertex/Index/Indirect` 用途位已保留。
- 回读每次新建暂存资源，适合调试和测试，不适合每帧大量使用。
- 参数块上限 128 字节。
