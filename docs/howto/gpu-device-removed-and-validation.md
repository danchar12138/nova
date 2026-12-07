# 怎么排查 D3D12 验证错误和设备被移除

## 目标

用调试层或 GPU-based validation（GBV）找出错误的 D3D12 用法；设备被移除（`NV-GPU-0003`）时找到 DRED 报告并读懂；认出已知的 DirectStorage GDeflate 间歇挂起，并用 `render.vgBackend: "cpu"` 规避。

## 前置

- 调试层依赖 Windows 可选功能 Graphics Tools（提供 `DXGIDebug.dll`）。没有它，`D3D12GetDebugInterface` 返回 `0x887A002D`。安装需要管理员权限：`Add-WindowsCapability -Online -Name Tools.Graphics.DirectX~~~~0.0.1.0`（pitfalls 6）。
- 默认值：Debug 构建开调试层，Dev/Profile/Shipping 关（`options.cpp` 的 `defaultValidation`）。`nova.json` 没有验证选项，只能用命令行。
- 不要和别的 GPU 程序同时跑：并发用 GPU 会让结果不可信。

## 步骤

1. 开调试层并让运行带审计：

   ```
   python tools/nova.py run examples/05-pbr-spheres validation=1 headless=1 frames=300
   ```

   `validation=0|1|gbv`（也接受 `on`/`off`）。显式要求验证而调试层不可用时，引擎以**退出码 4** 失败，日志 `NV-ENV-0001` 加上 Graphics Tools 的提示，不会给出"零错误"的假报告（pitfalls 8）。
2. 怀疑资源状态或描述符类型错时用 GBV（很慢，只对小场景用）：

   ```
   python tools/nova.py run <项目> validation=gbv headless=1 frames=120
   ```

   典型发现：读写缓冲没有传 `.uav`，GBV 报 `Descriptor type doesn't match shader register type`（pitfalls 19）。
3. 读结果。每条调试层 error 写成 `cat: "d3d12"`（NVRHI 自己的是 `cat: "nvrhi"`）、`code: "NV-GPU-0002"`、消息 `[<消息 id>] <文本>`；最后一行 JSON 的 `validation` 字段是 `{"enabled":true,"errors":N,"live_objects":M,"audited":true}`，`enabled` 是**实际生效**的状态。有错误或存活对象时结果是 `validation-errors`、退出码 1。
4. 设备被移除时，引擎在每帧录制前和渲染出错时检查，然后写两个文件并致命退出：
   - `<项目>/.nova/crash/dred-<时间戳>.txt`（DRED 报告）
   - `<项目>/.nova/crash/crash-<时间>.txt` 和同名 `.dmp`（崩溃报告，见 `docs/architecture/package.md`）

   日志里有 `device removed, reason 0x887a0006; DRED report: <路径>`（`0x887a0006` = `DXGI_ERROR_DEVICE_HUNG`）。
5. 读 DRED 报告，结构固定：
   - `reason:` HRESULT；下一行 `video memory (this process): local (VRAM): usage X MB, budget Y MB; non-local ...`，看是不是显存吃紧。
   - `auto breadcrumbs`：每个命令列表一个 `node`，`K operations, M completed`；`op N: type T "标记"` 里 `type` 是 `D3D12_AUTO_BREADCRUMB_OP` 的数值，`"标记"` 是录制时的 pass 名；**`<-- first operation that did NOT complete`** 就是挂住时正在跑的操作。操作很多时只列前 16 个和未完成点前后 12 个。
   - `page fault at GPU virtual address ...` 后面列出现存和刚释放的分配（名字就是创建资源时的 `name`），用来找"用了已释放的资源"。
6. 隔离。把问题缩小到一个 pass：`nova ctl graph` 看 pass 列表，`nova ctl set render.mode=raster` 之类关掉整条路径，或在小项目里用 `RenderGraph` 单独跑那个 pipeline。
7. 注入测试（只验证报告链路，Debug/Dev 构建）：`nova run <项目> inject=device-removed`（第 3 帧移除设备），也可 `inject=d3d-error` 制造一条验证错误。

## 已知的间歇挂起：DirectStorage GDeflate（ADR 0018、0019）

显存预算场景（`bench/scenes/vram-pressure`）曾在第 470 帧左右设备被移除，DRED 的未完成操作是 `type 36`（`EXECUTEMETACOMMAND`，DirectStorage 的 GPU 解压元命令）；GPU 利用率 100%，帧时间已在 20 到 50 ms。出现与否随机器状态变化，根因没有确认。规避：

```json
"render": { "vgBackend": "cpu" }
```

或脚本里 `renderer.virtualGeometry.settings.backend = "cpu"`（`"auto"|"directstorage"|"cpu"`）。页面改由 CPU 解压，吞吐从约 9 GB/s 降到约 0.7 GB/s。它**只是规避手段，没有被证明能消除挂起**。再核对一下 `renderer.virtualGeometry.stats.backend` 确认走的是 `cpu`。每帧加载页数过多会和渲染抢 GPU（pitfalls 54）：`maxLoadsPerFrame` 32、`maxPending` 64 是验证过的安全值，不要调大。

## 怎么确认成功

- 验证：最后一行 JSON `validation.errors == 0` 且 `live_objects == 0`、`audited: true`，`result` 是 `ok`。
- 规避生效：日志里有页池相关的 `virtual geometry:` 行，`stats.backend` 为 `"cpu"`，同一场景多次运行不再出现 `NV-GPU-0003`。（挂起是间歇的，几次通过不等于已修好。）

## 失败时看哪里

| 现象 | 原因 | 处理 |
|---|---|---|
| 退出码 4，`NV-ENV-0001` | 要求了验证但没装 Graphics Tools | 装可选功能，或 `validation=0` |
| 日志 `NV-GPU-0006` 警告 | 调试层不可用，设备以 Off 继续（未显式要求验证时） | 同上 |
| `NV-GPU-0002` `[<id>]` 错误 | 调试层报了 API 误用 | 按消息修；资源状态类先查是否漏了 `.uav`、是否 bindless 资源没"touch"（pitfalls 19、46） |
| 警告 `(streamline internal resource)`，消息含 `'nv.sl.` 和 `RESOURCE_BARRIER_BEFORE_AFTER_MISMATCH` | **允许的**：DLSS 光线重建加动态分辨率，Streamline 2.14 内部缓冲区的状态记录（ADR 0019 第 4 条） | 不计入 `validation.errors`；Streamline 升级后需重新检查。其他 `nv.sl.` 之外的屏障错误仍然是错误 |
| `live_objects` > 0 | 退出时有对象没释放 | 日志 `live object at shutdown`；检查 `dispose()`，Streamline 要求先关帧生成再 `slShutdown`（pitfalls 26） |
| `NV-GPU-0003`，未完成操作 `type 36` | 上面的 GDeflate 间歇挂起 | `vgBackend: "cpu"`；报告 DRED 文件 |
| `NV-GPU-0003`，别的操作 | 真正的着色器死循环、越界、状态错 | 对照 `"标记"` 找 pass，用 `validation=gbv` 重现 |
| 设备超时随 `poolMB` 重建出现 | 页加载过多（pitfalls 54） | 降低 `maxLoadsPerFrame`/`maxPending` 或用 CPU 后端 |
| 无头运行挂起不退出 | 缺 `headless=1` 开了窗口，管道输出阻塞（pitfalls 52） | 加 `headless=1` 或用 `nova bench` |
| 其他 `NV-GPU-0001`/`0004`/`0005` | 设备创建、交换链、截图失败 | 见 `docs/errors.md`，`nova doctor` |

## 相关文档

- `docs/architecture/rhi.md`、`docs/architecture/gpu.md`、`docs/architecture/vgeo.md`、`docs/architecture/package.md`（崩溃报告）
- `docs/decisions/0018-p15-release.md`（已知问题 1、5）、`docs/decisions/0019-post-1.0-fixes.md`（第 3、4 条）
- `docs/errors.md`（`NV-GPU-0001..0007`、`NV-ENV-0001`）、`docs/architecture/pitfalls.md`（6、8、19、20、46、49、54）
- `docs/third-party/directstorage.md`、`docs/third-party/agility-sdk.md`、`docs/third-party/streamline.md`、`docs/third-party/nvrhi.md`
