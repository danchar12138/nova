# 怎么写 Slang 材质、自定义后处理和计算管线

## 目标

在项目的 `shaders/` 里写 Slang 着色器，并用三种方式接进引擎：自定义材质（`SlangMaterial`，前向遍）、后处理（独立的 `RenderGraph` 或 `renderer.post` 里的 `PostEffect`）、通用计算管线；热重载并读懂编译错误。

## 前置

- 着色器文件放在 `<项目>/shaders/`。`createComputePipeline({ file })` 和 `SlangMaterial({ file })` 的路径相对它；找不到时再找引擎的 `lib/shaders/`（所以内置的写法是 `file: "nova/post_vignette.slang"`），仍找不到报 `NV-SHADER-0002`。
- 引擎模块在 `lib/shaders/nova/*.slang`，用 `import nova.<名>;` 引入。常用：`nova.forward`（材质接口，含 `common`、`pbr`、`envlight`、`shadowdata`、`lighting`）、`nova.noise`（和 CPU `lib/nova/procgen/noise.ts` 结果一致）、`nova.post_common`（`postLuma`、`postGradientNoise` 等）、`nova.sampling`、`nova.common`。引擎自己的材质入口是 `forward_standard.slang`，示例是 `examples/09-slang-material/shaders/hologram.slang`。
- 参数块规则（`docs/architecture/gpu.md`）：着色器里写 `ConstantBuffer<Params> p : register(b0);`，作为 root constants 传入，**总大小 ≤ 128 字节**；资源（纹理、缓冲、采样器）写成 `DescriptorHandle<T>` 字段（占 8 字节，降级成 `uint2`）。更大的数据放进缓冲，用句柄访问。

## 步骤

1. **计算管线**（示例 01）：

   ```slang
   struct Params { DescriptorHandle<RWTexture2D<float4>> output; uint2 size; float time; };
   ConstantBuffer<Params> p : register(b0);
   [shader("compute")] [numthreads(8, 8, 1)]
   void main(uint3 id : SV_DispatchThreadID) {
       if (any(id.xy >= p.size)) return;
       p.output[id.xy] = float4(float2(id.xy) / float2(p.size), 0.5 + 0.5 * sin(p.time), 1);
   }
   ```

   ```ts
   import { RenderGraph, TextureUsage, createComputePipeline, createTexture, onFrame, time } from "nova";
   const pipeline = createComputePipeline({ file: "pattern.slang" });   // entry 默认 "main"；可加 entry、name、defines: ["NAME=1"]
   const canvas = createTexture({ width: 1280, height: 720, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "canvas" });
   const graph = new RenderGraph()
       .compute("pattern", pipeline, () => ({ output: canvas.uav, size: [canvas.width, canvas.height], time: time.elapsed }), { threads: [canvas.width, canvas.height] })
       .present(canvas);
   onFrame(() => graph.execute());
   ```

   参数按字段名打包：向量写数组，矩阵写按列优先的扁平数组，数组字段写数组，结构写对象。**读写缓冲或纹理必须传 `.uav`**（pitfalls 19），只读的传资源本身。也可以直接 `pipeline.dispatchThreads(params, [w, h])`。
2. **自定义后处理（整幅图）**（示例 16）：`new Renderer({ present: false })` 渲染，再用自己的 `RenderGraph` 对 `renderer.outputTexture` 跑计算 pass，最后 `.present(结果纹理)`；每帧 `renderer.render(scene, camera); post.execute();`。着色器参数里用 `DescriptorHandle<Texture2D<float4>> input` 和 `DescriptorHandle<RWTexture2D<float4>> output`。
3. **进内置后处理栈**（`renderer.post`，色调映射前的线性 HDR）：继承 `PostEffect`，管线在 `apply` 里惰性创建，`dispose()` 释放（pitfalls 92），模板就是 `lib/nova/render/post/vignette.ts`：

   ```ts
   import { PostEffect, type PostContext, createComputePipeline, type ComputePipeline, type GpuTexture } from "nova";
   class Tint extends PostEffect {
       readonly name = "tint";
       private pipeline: ComputePipeline | null = null;
       apply(ctx: PostContext, input: GpuTexture): GpuTexture {
           this.pipeline ??= createComputePipeline({ file: "tint.slang", name: "tint" });
           const output = ctx.acquire();   // 栈回收的临时纹理，不要写 input
           this.pipeline.dispatchThreads({ input, output: output.uav, size: [ctx.width, ctx.height] }, [ctx.width, ctx.height]);
           return output;
       }
       override dispose(): void { this.pipeline?.dispose(); this.pipeline = null; }
   }
   renderer.post.add(new Tint(), "color-grade");   // 省略第二个参数则追加到末尾
   ```

   `renderer.effects` 是另一个栈（渲染分辨率、TAA 之前，用于雾这类需要被抗锯齿的效果）。关闭的效果零开销。
4. **自定义材质**（示例 09）：`new Mesh(geometry, new SlangMaterial({ file: "hologram.slang", transparent: true, side: DoubleSide, params: { tint: [0.2, 0.8, 1, 1], scanSpeed: 3 } }))`。`params` 可以是返回对象的函数，每帧重读。着色器的固定骨架：`import nova.forward;`、`struct MaterialParams {...}`、`struct Params { ForwardParams engine; MaterialParams material; }`、`ConstantBuffer<Params> p : register(b0);`、一个实现 `IMaterial.evaluate(MaterialInput i)` 的结构（返回 `Surface`，从 `defaultSurface()` 起改 `baseColor`、`roughness`、`normal`、`emission`、`opacity`），以及入口 `vsMain`（调 `forwardVertex(p.engine, vertexId)`）和 `psMain`（调 `forwardPixel(p.engine, m, i, frontFace)`）。`MaterialInput` 有 `position`、`normal`、`viewDir`、`uv0`、`time` 等。**`MaterialParams` 的预算**：JSDoc 写 64 字节，但 `ForwardParams` 自己有 9 个句柄加一个 `uint`（约 76 字节），按字段推算 `material` 只剩约 48 字节；超出 128 字节的报错文字未验证，保守写法是 `MaterialParams` 不超过 48 字节。
5. **热重载**：保存 `.slang` 文件（`hot=1` 为默认），引擎只重编依赖该文件的管线，成功才替换；也可以手动 `python tools/nova.py ctl reload what=shaders`。着色器参数布局变了，TS 侧在下一次使用时自动重新读布局。**改着色器后重新打包要重新记录**（pitfalls 87）。

## 怎么确认成功

- 日志出现 `shader … reloaded in N ms`（热重载成功），且没有 `NV-SHADER-0001`。
- 材质：`nova ctl screenshot` 看画面；SlangMaterial 物体按距离从远到近画在前向遍里，`nova ctl graph` 能看到 `forward` pass 和它的 `gpu_ms`。
- 自己的 `RenderGraph` pass：`nova ctl graph` 列出 pass 名和 `kind`、`pipeline`。
- `nova check <项目>` 通过（类型检查），`nova test <项目> --golden` 比对黄金图（示例 09、16 都有 `golden/`）。

## 失败时看哪里

| 症状 | 原因 | 处理 |
|---|---|---|
| `NV-SHADER-0001`，消息 `error[E30015]: …`、下一行 ` --> 文件:行:列` | Slang 编译错误；日志里是 Slang 原文（文件、行、列），首次创建失败的表现（抛错还是返回错误）未验证；热重载时失败**继续用旧管线** | 按行号改；保存后自动重试 |
| `warn` 级 `Slang warnings in …` 也带 `NV-SHADER-0001` | 只是警告，着色器可用 | 修掉以保持日志干净 |
| `NV-SHADER-0002` | 文件不在 `shaders/`（或 `lib/shaders/`），或入口名与 `[shader(...)]` 函数不符 | 检查路径和 `entry` |
| `NV-GPU-0007`：`parameter 'x' …` | 参数字段名不存在、长度不对、类型不对、资源句柄传了普通值 | 消息带字段路径；字段名以着色器里的为准，数组/向量长度要对 |
| `NV-GPU-0007`：`has no read-write view` | 要当 UAV 的纹理/缓冲创建时没有 `Storage` 用途 | 创建时加 `TextureUsage.Storage` / `BufferUsage.Storage` |
| 偶发 `DXGI_ERROR_DEVICE_HUNG`，或调试层报 `Descriptor type doesn't match` | 读写资源没传 `.uav`（pitfalls 19） | `validation=gbv` 重现并改 |
| 只靠堆索引读取的资源状态错 | 没在参数里绑定它（pitfalls 46） | 加一个不使用的参数绑定（touch） |
| 画面什么都不画但无报错 | 变量名遮蔽成员等逻辑错误（pitfalls 47） | 先看截图，再跑 `nova bench` |
| 打包版本里 `is not in the packaged shader cache` | 管线只在运行时某分支创建，记录运行没覆盖（pitfalls 85） | 用 `package.record` 参数组或更长的 `package.frames` |
| 材质在 hybrid/pt 里不参与光线 | `SlangMaterial` 只走前向遍（ADR 0019） | 已知限制；要进路径追踪请用 `OpenPBRMaterial` |

## 相关文档

- `docs/architecture/gpu.md`（参数块、着色器、热重载）、`docs/architecture/render.md`（前向 pass）、`docs/architecture/post.md`、`docs/architecture/script.md`（热重载日志）
- `docs/errors.md`（`NV-SHADER-0001`、`NV-SHADER-0002`、`NV-GPU-0007`）、`docs/architecture/pitfalls.md`（9 到 11、19、46、85、87、88）
- `docs/third-party/slang.md`、`docs/third-party/dxc.md`、`docs/third-party/nvrhi.md`
- 示例 `examples/01-compute-pattern`、`09-slang-material`、`16-custom-pass`、`25-post-effects`、`37-particles`（替换粒子的三个 Slang 阶段）
