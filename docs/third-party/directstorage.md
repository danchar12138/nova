<!-- nova-third-party: row="DirectStorage" version="1.4.0" -->
# DirectStorage 1.4.0（虚拟几何页的磁盘到显存流送，GDeflate 压缩与 GPU 解压）

| 项 | 内容 |
|---|---|
| 版本 | 1.4.0（NuGet `microsoft.direct3d.directstorage` 1.4.0；`dstorage.h`：`DSTORAGE_SDK_VERSION 400`） |
| 锁定位置 | `third_party/downloads.json` 条目 `directstorage`（NuGet URL、sha256 `0838e7f7…`、`vendor_sha256`）；压缩包 `third_party/vendor/directstorage.zip`；`third_party/VERSIONS.md` 的 "DirectStorage" 行 |
| 本文依据 | `third_party/_downloads/directstorage/native/include/dstorage.h`、`dstorageerr.h`；`README.md`（更新日志 1.0–1.4）；`distributable_files.txt`（只有 `dstorage.dll`、`dstoragecore.dll`）；`native/bin/x64/`、`native/lib/x64/dstorage.lib` 的文件清单；引擎侧 `engine/script/src/vg_directstorage.{h,cpp}`、`engine/asset/src/vgeo_codec.cpp`、`engine/script/src/api_vgeo.cpp`、`lib/nova/render/vgeo.ts` |
| 许可 | 微软可再分发条款（`VERSIONS.md` 写的；`LICENSE.txt` 管 `native/bin/`，`LICENSE-CODE.txt`（MIT）管 `native/include/`）。`downloads.json` 的 `license` 字段写的是 "MIT (DirectStorage 1.4.0 runtime and headers; GDeflate codec)"，与 VERSIONS.md 的说法不完全一致：以包内 `LICENSE.txt` 为准，公开仓库前必须核对（ADR 0019 第 1 条） |
| 引擎里的位置 | `engine/script/src/vg_directstorage.{h,cpp}`（运行时流送，`VgDirect`）；`engine/asset/src/vgeo_codec.cpp`（烘焙时压缩/回退解压，`vgCompressPage`/`vgDecompressPage`）；`engine/script/src/api_vgeo.cpp`（`vgSetBackend`、`vgBenchLoad`）；`lib/nova/render/vgeo.ts`（`VirtualGeometrySettings`）；CMake `nova_dstorage`（`third_party/CMakeLists.txt`，只含头文件，不链接 `dstorage.lib`） |

## 它在 nova 里做什么

只服务**虚拟几何（`VirtualGeometry`/NVG1 容器）的页流送**（ADR 0011 第 5、9 条）：容器里每页 128 KB，编码 0 = 原样、1 = GDeflate（`VgPageEntry::codec`）。DirectStorage 直接把一页从文件读进页池缓冲，GDeflate 由运行时在 GPU 上解压；没有 `dstorage.dll` 时自动走 CPU 路径（约 0.7–0.8 GB/s，对比 DirectStorage 约 9 GB/s，P8-4）。**不**用于 `.pak`：`game.pak` 是 zlib 的 NPK1，由 CPU 解压（ADR 0017 第 1 条）。烘焙时的 GDeflate 压缩也来自这个库的 `DStorageCreateCompressionCodec`。没有用到 1.4 新增的 Zstd、GACL shuffle、`CreateQueue1`、`DStorageSetConfiguration*`。

## 引擎怎么接它

调用链（运行时）：TS `VirtualGeometrySettings.backend`（`"auto"|"directstorage"|"cpu"`，默认取 nova.json `render.vgBackend`，否则 `"auto"`）→ `VirtualMesh.setBackend`（`lib/nova/scene/virtualmesh.ts`）→ `native.vgSetBackend` → `vgSetBackend`（`api_vgeo.cpp`）→ `VgDirect::create(device, containerPath)` → 每帧 `enqueue` / `submit` / `poll`。

| 步骤 | 函数 | DirectStorage API |
|---|---|---|
| 加载 | `factory()`（进程内一次）：`LoadLibraryW(L"dstorage.dll")`（exe 旁），`GetProcAddress("DStorageGetFactory")` | `DStorageGetFactory` → `IDStorageFactory`；`SetStagingBufferSize(256 MB)`（默认 32 MB） |
| 队列 | `VgDirect::create` | `OpenFile` → `IDStorageFile`；`DSTORAGE_QUEUE_DESC{ SourceType=FILE, Capacity=DSTORAGE_MAX_QUEUE_CAPACITY(0x2000), Priority=NORMAL, Device }` → `CreateQueue`（不是 `CreateQueue1`）；`ID3D12Device::CreateFence` |
| 请求 | `enqueue(entry, pool, destOffset, tag)`：在途 + 未提交 ≥ 8000 时返回 false | `DSTORAGE_REQUEST`：`Source.File{Offset=fileOffset, Size=storedBytes}`，`Destination.Buffer{pool, destOffset, Size}`；codec 1 → `CompressionFormat = DSTORAGE_COMPRESSION_FORMAT_GDEFLATE`，`UncompressedSize = rawBytes`；codec 0 → `FORMAT_NONE`；`EnqueueRequest` |
| 提交 | `submit()`：一批一个围栏值 | `EnqueueSignal(fence, ++signalled)` + `Submit()` |
| 轮询 | `poll()`：围栏完成的批次整批算完成 | `fence->GetCompletedValue()`；`RetrieveErrorRecord` → `FirstFailure.HResult` 失败时 `NV-IO-0001` 警告 "DirectStorage request failed: 0x…"，该页回退 CPU |
| 压缩（烘焙） | `vgCompressPage` | `DStorageCreateCompressionCodec(GDEFLATE, 1 线程, …)`（每线程一个 codec）、`CompressBufferBound`、`CompressBuffer(DSTORAGE_COMPRESSION_DEFAULT)`；压缩后不比原始小就存原样 |
| 解压（CPU 回退） | `vgDecompressPage` | `IDStorageCompressionCodec::DecompressBuffer` |
| 析构 | `~VgDirect` | 等围栏到最后一个值（最多 10 s），因为在途请求还在写页池 |

页池缓冲必须带 `BufferUsage.Streaming`（停在 COMMON 状态，两个命令列表之间 DirectStorage 才能写；`docs/architecture/vgeo.md`）。DirectStorage 请求失败的页自动走 CPU 路径。

## 开关与参数

| 键 | 默认 | 效果 |
|---|---|---|
| nova.json `render.vgBackend` / TS `renderer.virtualGeometry.settings.backend` | `auto` | `auto`：有 `dstorage.dll` 和设备就用 DirectStorage，否则 CPU；`cpu`：**绕开 GPU 解压元命令**（挂起的规避手段，吞吐更低）；`directstorage`：不可用时抛 `NV-ASSET-0001`（"DirectStorage is not available"） |
| `settings.maxLoadsPerFrame` | 32 | 每帧新开始的页加载数（128 曾导致设备超时，见下） |
| `settings.maxPending` | 64 | 同时在途页数（256 曾导致设备超时） |
| `settings.maxUploadsPerFrame` | 96 | CPU 路径每帧写进页池的页数 |
| `settings.evictAfterFrames` | 8 | 页多少帧不用才可淘汰 |
| `settings.blocking` | false | 每帧等所有请求页（确定性截图/测试用，慢） |
| `settings.poolMB` | 0 | 0 = 显存预算 − 当前用量 − 1 GB，最多 4 GB − 128 KB |
| `renderer.vramBudget` / nova.json `render.vramBudget` | 0 | 0 = OS 允许的 80%；超出会先缩页池再降渲染分辨率 |
| C++ 常量 | 暂存区 256 MB、队列容量 0x2000、在途上限 8000 | `vg_directstorage.cpp` 里写死 |
| 未使用但可用的开关 | `DStorageSetConfiguration(DSTORAGE_CONFIGURATION{DisableGpuDecompressionMetacommand, DisableGpuDecompression, …})` | 必须在第一次 `DStorageGetFactory` 之前调用。`DisableGpuDecompressionMetacommand=TRUE` 强制用内置回退着色器（不走元命令），`DisableGpuDecompression=TRUE` 强制 CPU 解压；nova **没有**暴露或试过它们，是否能避免挂起：**未验证** |

## 关键 API 速查

| 符号 | 头文件 | 说明 |
|---|---|---|
| `DStorageGetFactory`、`IDStorageFactory::OpenFile/CreateQueue/SetStagingBufferSize` | `dstorage.h` | 运行时按名字取，不链接 `dstorage.lib` |
| `DSTORAGE_QUEUE_DESC`、`DSTORAGE_MAX_QUEUE_CAPACITY`、`DSTORAGE_PRIORITY_*` | `dstorage.h` | `Priority` 取 -1..2 |
| `DSTORAGE_REQUEST`（`Options{SourceType, DestinationType, CompressionFormat}`、`Source.File`、`Destination.Buffer`、`UncompressedSize`） | `dstorage.h` | 目的地是 `ID3D12Resource` 缓冲 |
| `IDStorageQueue::EnqueueRequest/EnqueueSignal/Submit/RetrieveErrorRecord`、`DSTORAGE_ERROR_RECORD` | `dstorage.h` | nova 用围栏而非 `EnqueueStatus` |
| `IDStorageQueue2::GetCompressionSupport` → `DSTORAGE_COMPRESSION_SUPPORT_{GPU_OPTIMIZED,GPU_FALLBACK,CPU_FALLBACK,…}` | `dstorage.h` | 可以用来判断这台机器走哪条解压路径；nova **没调**，所以日志里看不到 |
| `DStorageCreateCompressionCodec`、`IDStorageCompressionCodec::CompressBuffer/DecompressBuffer/CompressBufferBound` | `dstorage.h` | 烘焙与 CPU 回退；`DSTORAGE_COMPRESSION_DEFAULT` |
| `DSTORAGE_COMPRESSION_FORMAT_GDEFLATE`（=1）、`_NONE`；1.4 新增 `_ZSTD`、`_UNSPECIFIED` | `dstorage.h` | |
| `DStorageSetConfiguration/1/2`、`DSTORAGE_DEBUG_*` | `dstorage.h` | nova 未用 |
| HRESULT `E_DSTORAGE_*` | `dstorageerr.h` | 如 `E_DSTORAGE_STAGING_BUFFER_LOCKED` |

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| 设备被移除，DRED 停在**操作类型 36**（DirectStorage 的 GDeflate 元命令），常伴 DLSS-G pacer 等 GPU 栅栏超时（`NV-GPU-0003`） | **根因未确认**；显存预算场景第 470 帧左右连续 5 次，十几分钟后同一代码连续 6 次通过，与窗口线程化、DDGI 改动都没有被证明有关（ADR 0018 偏离/已知问题、ADR 0019 第 3 条） | 规避：`"render": { "vgBackend": "cpu" }`。这**只是规避**，没有被证明能消除挂起。诊断：读 `.nova/crash/dred-*.txt`（见 `agility-sdk.md`）；不要把它归因于已修复的 1.4 屏障问题（见"版本相关事实"） |
| 原生 1440p 无头在页池重建后帧时间 8 ms → 200 ms，最终 `0x887a0006` | GDeflate 在 GPU 上和渲染抢时间（pitfalls #54，P08-notes） | 用默认的 `maxLoadsPerFrame=32`、`maxPending=64`；不要为了流送更快调大 |
| `NV-ASSET-0001` "DirectStorage is not available (dstorage.dll missing or no GPU device)" | 显式 `directstorage` 但 exe 旁没有 `dstorage.dll`/`dstoragecore.dll`，或页池缓冲没有原生资源 | `engine/app/CMakeLists.txt` 会复制这两个 DLL；`auto` 则静默走 CPU |
| 日志 `NV-IO-0001` "DirectStorage request failed: 0x…" | 请求失败（文件被占用、偏移越界、数据损坏）；GPU 解压不会报坏数据的错而是直接 TDR（1.3 更新日志），CPU 解压才报 | 页自动回退 CPU；检查容器文件是否被重烘焙/截断 |
| 页池缓冲上调试层报状态错误 | 页池缓冲不是 `BufferUsage.Streaming`（DirectStorage 写时必须是 COMMON） | 保持 `Streaming` 用途 |
| 打包后流送退回 CPU | 包里缺 `dstorage*.dll`（`runtime_files`）或在无 GPU 设备的环境 | `nova package --verify`；`docs/architecture/package.md` |
| `vgeo` 烘焙出的容器没有压缩 | 烘焙时 `dstorage.dll` 不在 exe 旁（`compress` 回退为原样存储） | 确认 exe 旁有 DLL；`vgCodecAvailable()` |
| 非 NVIDIA 显卡上的 DirectStorage 路径/CPU 回退性能 | 只在 RTX 5070 Ti Laptop + NVMe 上测过（P08-notes） | 未验证 |

## 版本相关事实

- 1.4 更新日志的缺陷修复：**修复了一处缺失的 GPU 屏障，它会让 GDeflate GPU 解压在暂存缓冲清零前就开始**。1.4.0 已经包含这个修复，所以 nova 的挂起不是这个已知缺陷。
- 1.3 起内置 CPU 解压会对损坏的 GDeflate 数据返回失败；GPU 解压遇到损坏数据会让驱动 TDR，请求失败（更新日志）。
- 1.2.4：GPU 解压着色器改为 HLSL 2021 兼容，修复旧 GPU 的 TDR。更早的版本不在讨论范围。
- 1.4 的 Zstd 在某些 GPU 上走 CPU（`GetCompressionSupport` 报 `CPU_FALLBACK`），只对 Zstd 成立，nova 不用 Zstd。
- `CreateQueue()` 创建的队列行为与 1.3 相同；`CreateQueue1()` 才声明压缩格式。
- DirectStorage 的 GPU 解压是否用元命令取决于驱动：操作类型 36 对应元命令是 ADR 0019 的观察，枚举编号来自 DRED 的数字输出，不同 Agility/驱动版本下编号可能变（**升级后要重新核对**）。
- 量化事实：DirectStorage + GDeflate 约 9.33 GB/s，CPU 4 线程约 0.80 GB/s（P8-4）；暂存区 256 MB。
- 许可警告：没有。允许的日志噪声：无。

## 升级检查清单

1. 取新 NuGet 包：改 `downloads.json` 的 `directstorage`（URL、`sha256`、`vendor_sha256`，`nova fetch --vendor`）、`VERSIONS.md`；写 ADR。
2. 读新包 `README.md` 更新日志：看有没有关于 GDeflate GPU 解压、元命令、屏障、TDR 的修复。**这是目前唯一可能消除操作类型 36 挂起的途径**，有的话要用显存预算场景（`nova accept P15`）连续跑多次判断，不能靠一次通过下结论；若确认修复，更新 ADR 并考虑把 `vgBackend` 默认值保持 `auto`。
3. 对比 `dstorage.h` 里 `DSTORAGE_REQUEST`、`DSTORAGE_QUEUE_DESC`、`DSTORAGE_SDK_VERSION` 是否变化；`vg_directstorage.cpp` 必须零警告（`/W4 /WX`）。
4. 重新核对 DRED 里 GDeflate 元命令的操作类型编号，更新本文、`agility-sdk.md` 和 ADR 里的 "36"。
5. 跑：`nova accept P8`（P8-4 吞吐 ≥ 2 GB/s、P8-8 零验证错误）、`nova accept P15`、`examples` 里虚拟几何示例的黄金图；`nova package --verify`（DLL 在包里）。
6. 同步本文开头的 `version=`、"版本"、"本文依据"、"版本相关事实"。
