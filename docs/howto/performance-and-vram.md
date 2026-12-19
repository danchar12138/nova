# 怎么测性能、找瓶颈和控制显存

## 目标

得到可比较的帧时间分布（p50/p95/p99）、每个 pass 的 GPU 耗时和显存；定位是游戏线程、渲染线程还是 GPU 慢；避开两类常见的渲染端性能陷阱（`InstancedMesh` 整块重读、会变化的大批实例反复重建 TLAS）。

## 前置

- 只用 Dev 构建（`nova build`，默认）测性能；Debug 构建很慢，调试层会拖慢 GPU。
- 测量必须带固定种子：不带 `seed=` 的 `nova run` 用真实时间步长，一帧慢了下一帧模拟步数变多（pitfalls 34）。`nova bench` 总是带 `seed=1`、`hot=0`、`ctl=0`。
- 无头 bench 没有交换链：没有 DLSS 和帧生成。要看渲染帧率/显示帧率/Reflex 延迟用 `windowed=1`（会开真实窗口几秒）。
- 不要和其他 GPU 程序同时测，数字会不可信。
- `bench` 保留 `engine_upscaling` 宿主配置。环境不足退出 4，不替换后端；脚本故障、帧数不足、适配器或宿主超分配置跨次不一致不记中位数。渲染器局部覆盖、动态分辨率及逐帧场景条件需另行记录，不能只靠宿主配置证明同画质。

## 步骤

0. **先跑 `nova review <项目>`**：它做静态扫描、无头运行并读下面这些数据，直接指出最慢的 pass、上千个独立 Mesh、会变化的实例集等常见问题和修法（见 [top-quality-and-performance.md](top-quality-and-performance.md)）；下面是手工逐项测量。
1. 跑基准（前 8 帧预热不计，多次运行取中位数，结果追加到 `<项目>/.nova/bench/history.jsonl`）：

   ```
   python tools/nova.py bench examples/10-city runs=3 frames=300
   python tools/nova.py bench bench/scenes/b4-lights runs=1 frames=600 windowed=1 upscaler=dlss quality=quality
   ```

   其余 `key=value` 原样传给 `nova run`（`res=`、`validation=`、`mode=`、`upscaler=` ...）。stderr 每次运行一行 `game thread p50 … render thread cpu p50 … gpu p50 … gpu p95 …`，最后一行 stdout 是 JSON。
2. 读 JSON 的字段：

   | 字段 | 含义 |
   |---|---|
   | `game_ms.p50/p95/p99` | 游戏线程每帧：脚本、物理、录制命令 |
   | `cpu_ms.*` | 渲染线程的录制和提交 |
   | `gpu_ms.*` | GPU 帧时间（D3D12 时间戳） |
   | `passes_gpu_ms` | 每个 pass 的 GPU 中位耗时，如 `resolve`、`restir`、`hybrid`、`upscale` |
   | `frame_ms.p99/max` | 墙钟帧间隔（含等待），最长帧在这里看 |
   | `vram_mb` | 显存用量 |
   | `display`、`latency_ms` | 仅 `windowed=1`：`render_fps`、`display_fps`、`os_present_fps`、Reflex 延迟 |

   瓶颈判断：`game_ms` 大 → 脚本/物理；`cpu_ms` 远大于 `gpu_ms` → 渲染线程（先查 TLAS，见步骤 5）；`gpu_ms` 大 → 看 `passes_gpu_ms` 里最大的几项。
3. 给项目设红线，超限退出码 3（`result: "over-budget"`）：nova.json `"bench": { "gpu_ms_p95": 12, "game_ms_p50": 8 }`（只认 `gpu_ms_*` 和 `game_ms_*` 开头的键，后缀是 p50/p95/p99）。
4. 运行中看实时数据（需要 `nova run` 在后台跑，窗口模式或 `headless=1`）：

   ```
   python tools/nova.py ctl perf.get
   python tools/nova.py ctl graph
   ```

   `perf.get` 返回 `cpu_ms{script,render_thread}`、`gpu_ms`、`passes[{name,gpu_ms}]`、`passes_gpu_ms_sum`、`passes_available`、`passes_frame`、`vram_mb`、`memory_mb`、`gpu_objects`、`display`。`graph`（`graph.get`）列出每个 `RenderGraph` 的 pass，带 `gpu_ms` 和 `gpu_ms_total`；pass 之和等于帧总时间（pitfalls 17 的修复）。脚本里 `renderer.info` 有 `drawCalls`、`triangles`、`instances`、`lights`。`nova run` 结束时最后一行 JSON 的 `perf` 也有 `game_ms_p50/p95/p99`、`gpu_ms_p50/p95/p99`、`frame_ms_p99`、`frame_ms_max`。
5. 渲染端两个常见陷阱：
   - **`InstancedMesh` 只改了一部分实例**：对每个改过的实例 `mesh.addUpdateRange(i)`（或 `(start, count)`），再 `mesh.instanceMatrixNeedsUpdate = true`。不写范围就整块重读，5 万个实例每帧要几毫秒（pitfalls 36；`bench/scenes/b5-object-stress/src/main.ts`）。
   - **每隔几帧数量就变的大批实例**（植被、粒子网格）：设 `mesh.traced = false`，它仍被光栅化并投阴影贴图，但不进光追结构，否则实例数一变就整个重建 TLAS，3.5 万实例要 50 ms 以上（pitfalls 72）。判断办法：`renderer.render` 耗时远大于 GPU 耗时时，`nova ctl eval code="__novaRenderer.accelStats"` 看 `tlas` 是不是每帧都是 `"build"`。`Vegetation` 的绘制网格一直是 `traced = false`，光线通过它的**光追代理**看到植物（ADR 0031）：每个物种最近的 `rayBudget`（默认 1024）棵、`rayDistance` 以内、简化过的 `rayOnly` 实例，随光栅列表一起重填，TLAS 只多这几千个实例；`new Vegetation({ terrain, species, traced: false })` 关掉代理（光线穿过植物，太阳阴影靠补充阴影图）。自己的会变的大批实例要进光追：另建 `rayOnly = true; rayProxy = true` 的简化 `InstancedMesh`，限制数量，别让原网格进 TLAS。
6. 想看 CPU 函数级细节：`python tools/nova.py build --config profile`，再 `python tools/nova.py run --config profile <项目>`。Profile 配置才启用 Tracy（`TRACY_ENABLE`）；ctl 在 Profile 下只读（`perf.get`、`graph.get`、`log.tail` 等可用，`param.set` 不可用）。当前只埋了 6 个 `NOVA_ZONE`（`FrameRenderer::render`、`present`、`parallelFor`、`Streamline::create/record`、`Device::create`），没有 `FrameMark`；Tracy 查看器不在仓库里，连接方式未验证。
7. 贴图显存：glTF 和 `TextureLoader` 的贴图默认是 BC7/BC5 块压缩（约 RGBA8 的 1/4，含 mip）；`vram_mb` 异常大时先看是不是被 `compress = false` 或 nova.json `assets.compressTextures: false` 关掉了，或贴图不是 4 的倍数 / 小于 256（不压缩）。
7. 显存：`renderer.vramBudget`（nova.json `render.vramBudget`，MB，0 = OS 允许的 80%）。每 16 帧查 DXGI；超预算只报告压力，不自动缩虚拟几何页池或降低渲染分辨率；`degraded` 是保留的旧字段名，表示当前超预算。读数 `renderer.videoMemory`（`usageMB`、`budgetMB`、`degraded`）；运行结束日志有一行 `video memory (this process): local (VRAM): usage X MB, budget Y MB; ...`。

## 怎么确认成功

- 同一场景两次 `bench` 的 `gpu_ms.p50` 相差在几个百分点内（`windowed=1` 的 DLSS 运行会有更大波动）。
- 改动前后对比：`.nova/bench/history.jsonl` 每行一次结果，用脚本取同一字段对比。
- 优化 `InstancedMesh` 后 `game_ms.p50` 或 `cpu_ms.p50` 明显下降；加 `traced=false` 后 `accelStats.tlas` 不再每帧 `"build"`。
- 显存：`vram_mb` 稳定，`videoMemory.degraded` 为 false，`frame_ms.max` 没有长尾（ADR 0011 的显存压力场景阈值 50 ms）。
- 参考机（RTX 5070 Ti Laptop）的量级：后处理八效果全开约 1.8 ms（2560x1440，post.md）；B2 混合 DLSS 质量 1440p 67 fps（ADR 0012）。

## 失败时看哪里

| 症状 | 原因 | 处理 |
|---|---|---|
| bench 退出码 3 | 超出 nova.json 的 `bench` 红线 | 看 JSON 的 `exceeded`，对应的 `passes_gpu_ms` |
| bench 报 `not-built`（退出码 4） | 没有 `build/dev/bin/nova.exe` | `python tools/nova.py build` |
| bench 报 `run N failed` | 引擎启动失败（项目路径、`NV-APP-*`） | 读 stderr 尾部 400 字符；先单独 `nova run` |
| 逐次变慢的"死亡螺旋" | 没带 `seed=`，时间步长随帧时间变（pitfalls 34） | 用 `nova bench` 或加 `seed=1` |
| `render` 耗时远大于 `gpu_ms` | TLAS 每帧重建，或 InstancedMesh 整块重读 | 步骤 5 |
| 第一帧 / 切模式卡顿 | 着色器编译、DirectStorage 页池重建 | 看 `frame_ms.max`；打包版本用 `package.record` 预热（pitfalls 85） |
| 帧时间在 20 到 50 ms，随后 `NV-GPU-0003` | 页加载与渲染抢 GPU | 见 gpu-device-removed-and-validation.md |
| 窗口运行偶发 100 ms 以上卡顿 | 装了挂钩窗口消息的软件，消息循环阻塞（pitfalls 95，已用窗口线程化绕开） | 窗口线程已处理；仍卡时抓栈 |
| 物理步骤吃掉游戏线程 | 醒着的刚体太多（pitfalls 33） | 让大多数刚体睡着；`game_ms` 看 B5 |
| 显存涨不停 | 对象没 `dispose()`，日志 `NV-LEAK-0001` | 逐个释放；`perf.get` 的 `gpu_objects` 观察 |

## 相关文档

- 大纹理的显存：`VirtualTextureSet` 把 4096² 材质放进固定页池（默认 192 MB，`renderer.virtualTextures.settings.poolMB`），见 `docs/howto/virtual-textures.md`、ADR 0032
- `docs/architecture/ctl.md`（性能数据）、`docs/architecture/render.md`、`docs/architecture/vgeo.md`、`docs/architecture/core.md`（`profile.h`）
- `docs/decisions/0009-p6-gameplay.md`、`0011-p8-virtual-geometry.md`、`0012-p9-hybrid-rt.md`、`0015-p12-environment-fx.md`、`0018-p15-release.md`
- `docs/architecture/pitfalls.md`（17、33、34、36、72、95）
- `docs/third-party/nvrhi.md`、`docs/third-party/streamline.md`
- 基准场景 `bench/scenes/{b3-geometry,b4-lights,b5-object-stress,b7-world,vram-pressure}`


### 计时查询容量

`perf.get` 的 `passes_available` 表示逐 pass 数据是否完整。可用时，`passes_frame` 标明这些 pass 与 `gpu_ms` 共同对应的帧。设备计时查询池耗尽时，渲染命令继续完整执行，逐 pass 数据标记为不可用，`passes` 为空数组，`passes_frame` 与 `passes_gpu_ms_sum` 为 null。此时 `gpu_ms` 仍来自独立的整帧计时，不能拿缺失的 pass 数据计算比例，也不能把它当成零耗时。引擎记录 NV-GPU-0007 警告，待查询释放并完成一帧完整测量后恢复逐 pass 数据。

计时缺失不会调整画质、分辨率或渲染路径。三个整帧计时查询在创建阶段无法分配时，创建明确返回 NV-GPU-0007 错误。
