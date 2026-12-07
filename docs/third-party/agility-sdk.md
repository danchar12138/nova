<!-- nova-third-party: row="D3D12 Agility SDK" version="1.621.0" -->
<!-- nova-third-party: row="DirectX-Headers" version="v1.717.0-preview" -->
# D3D12 Agility SDK 与 DirectX-Headers（D3D12 运行时、调试层、DRED 与 GPU 验证）

| 项 | 内容 |
|---|---|
| 版本 | Agility SDK 1.621.0（`d3d12.h`：`D3D12_SDK_VERSION 621`；SDKVersion 621）；DirectX-Headers v1.717.0-preview（子模块，`git describe` = `v1.717.0-preview`，但它的 `directx/d3d12.h` 里 `D3D12_SDK_VERSION` 是 **616**，不是 621） |
| 锁定位置 | `third_party/downloads.json` 条目 `agility`（NuGet `microsoft.direct3d.d3d12` 1.621.0，sha256 `560fb6b1…`，`vendor_sha256`）；压缩包 `third_party/vendor/agility.zip`；DirectX-Headers 是 git 子模块 `third_party/directx-headers`；`third_party/VERSIONS.md` 的 "D3D12 Agility SDK"、"DirectX-Headers" 两行 |
| 本文依据 | `third_party/_downloads/agility/README.md`（更新日志）、`distributable files.txt`、`build/native/include/d3d12.h`、`d3d12sdklayers.h`、`build/native/bin/x64/` 文件清单；`third_party/directx-headers/include/directx/d3d12.h`；`third_party/nvrhi/include/nvrhi/d3d12.h`；`third_party/CMakeLists.txt`；`engine/app/src/main.cpp`、`engine/app/CMakeLists.txt`、`engine/rhi/src/device.cpp`；`docs/architecture/rhi.md` |
| 许可 | Agility SDK：微软可再分发条款（`LICENSE.txt` 管 `build/native/bin/`，`LICENSE-CODE.txt` 管头文件）；可再分发文件只有 `D3D12Core.dll`、`d3d12SDKLayers.dll`、`d3dconfig.exe`（`distributable files.txt`）；闭源，公开仓库前须核对（ADR 0019 第 1 条）。DirectX-Headers：MIT |
| 引擎里的位置 | `engine/app/src/main.cpp`（导出 `D3D12SDKVersion`/`D3D12SDKPath`）；`engine/app/CMakeLists.txt`（复制到 `bin/D3D12/`）；`third_party/CMakeLists.txt`（`nova_agility`、DirectX-Headers 子目录）；`engine/rhi/src/device.cpp`（调试层、GBV、DRED、信息队列、`checkDeviceRemoved`）；`engine/platform/src/adapter.cpp`（能力查询） |

## 它在 nova 里做什么

- **Agility SDK**：让游戏自带比系统新的 D3D12 运行时（`D3D12Core.dll`）和调试层（`d3d12SDKLayers.dll`）。引擎要求 SM 6.6、资源绑定 Tier 3、DXR 1.1（`adapter.cpp` 的能力检查）。1.621.0 更新日志：SM 6.10 转正式、深度/模板纹理的 UAV 转正式、Advanced Shader Delivery 默认 PSDB；1.620.0 起有 DX Dump Files（`ID3D12DeviceDumpFile`）、批量异步命令、Fence Barriers。nova **只用经典能力**，这些新特性都没有用到（`docs/decisions/0013-p10-path-tracing.md` 第 4 条：DXR 1.2 的 OMM/SER 未验证）。
- **调试层 / GPU 验证（GBV）/ 信息队列**：`validation=0|1|gbv`。
- **DRED**（设备移除扩展数据）：每次都开（与验证模式无关），设备被移除时写 `.nova/crash/dred-<时间戳>.txt`，这是 GPU 挂起的第一手证据（ADR 0003 第 2 条：用 DRED 代替 Aftermath）。
- **DirectX-Headers**：NVRHI 的 D3D12 后端需要它；子模块避免 NVRHI 在配置阶段联网（ADR 0003 第 1 条）。引擎自己的代码用的是 Agility 的 `<d3d12.h>`。

## 引擎怎么接它

| 环节 | 位置 | 做法 |
|---|---|---|
| 选择运行时 | `main.cpp` | `extern "C"` 导出 `const UINT D3D12SDKVersion = 621` 和 `const char* D3D12SDKPath = ".\\D3D12\\"`；**必须等于 NuGet 包版本的小版本号**，否则系统回退到自带运行时（`D3D12CreateDevice` 仍成功，但没有新特性、调试层 DLL 对不上） |
| 复制 | `engine/app/CMakeLists.txt` | 构建后把 `D3D12Core.dll` 复制到 `<bin>/D3D12/`；非 Shipping 再复制 `d3d12SDKLayers.dll`（`$<$<NOT:$<CONFIG:Shipping>>:...>`）。打包版只带 `D3D12/D3D12Core.dll`（ADR 0017 第 5 条） |
| 头文件优先级 | `third_party/CMakeLists.txt` | `nova_agility` 用 `target_include_directories(... BEFORE INTERFACE ".../_downloads/agility/build/native/include")`，因为它的 `d3d12.h` 与 Windows SDK 的包含守卫相同（`__d3d12_h__`），必须先于后者 |
| DirectX-Headers | `third_party/CMakeLists.txt` | `add_subdirectory(directx-headers)`，`DXHEADERS_BUILD_TEST/GOOGLE_TEST/INSTALL` 全 OFF；NVRHI 用 `NVRHI_FETCH_DIRECTX_HEADERS=OFF`，检测到 `Microsoft::DirectX-Headers`；`nvrhi/d3d12.h` 在没有 `NVRHI_D3D12_WITH_DXRCLUSTER`（nova 未开）时 `#include <directx/d3d12.h>` |
| 调试层 | `Device::create`（`device.cpp`） | `D3D12GetDebugInterface(ID3D12Debug)` → `EnableDebugLayer()`；`ValidationMode::GpuBased` 再经 `ID3D12Debug3::SetEnableGPUBasedValidation(TRUE)`；设备创建**之前**配置；失败记 `NV-GPU-0006` 并以 `Off` 继续，`Device::validation()` 返回实际生效的模式 |
| DRED | `Device::create` | 创建设备前 `ID3D12DeviceRemovedExtendedDataSettings1`：`SetAutoBreadcrumbsEnablement`、`SetPageFaultEnablement`、`SetBreadcrumbContextEnablement` 均 `D3D12_DRED_ENABLEMENT_FORCED_ON` |
| 信息队列 | `Device::create` | 验证开时取 `ID3D12InfoQueue1`，`RegisterMessageCallback(onD3DMessage)`：error/corruption 计入 `validationErrors` 并记 `NV-GPU-0002`，warning 记警告，其余 debug；`shutdown()` 里 `ReportLiveDeviceObjects` 审计存活对象 |
| 设备移除 | `Device::checkDeviceRemoved` | `GetDeviceRemovedReason()` → `writeDredReport`：`ID3D12DeviceRemovedExtendedData1::GetAutoBreadcrumbsOutput1`（每个命令列表的操作类型数字、第一个没完成的操作、`pBreadcrumbContexts` 里的标记字符串；超过 64 个操作只列前 16 个和未完成点前后 12 个）、`GetPageFaultAllocationOutput1`（缺页地址、现存/刚释放的分配）；日志 `NV-GPU-0003`；`run.cpp` 以 `fatal(GPU_3, ...)` 结束；`Present` 返回 `DXGI_ERROR_DEVICE_REMOVED/RESET` 同码 |

## 开关与参数

| 键 | 默认 | 效果 |
|---|---|---|
| `nova run validation=0\|off` / `1\|on` / `gbv` | Debug 配置 `Layer`，其余配置 `Off`（`defaultValidation()`） | 调试层 + NVRHI 验证 / 再加 GPU-based validation。**显式请求但调试层不可用 → 退出码 4、`NV-ENV-0001`**，不产出假的"零错误"报告（pitfalls #8） |
| 摘要 JSON `validation{enabled, errors, live_objects, audited}` | — | 实际生效的模式和计数（pitfalls #8：报告生效模式，不回显请求） |
| `.nova/crash/dred-*.txt` | 总是写 | DRED 报告，首行含设备移除原因和移除时的显存分段（`memoryText`） |
| CMake `NOVA_AGILITY_SDK_VERSION` | 621 | 与 `main.cpp` 的 `D3D12SDKVersion` 同值，手工同步（`main.cpp` 里没有从 CMake 读） |
| Windows 可选功能 Graphics Tools | 需安装 | 调试层运行时加载系统的 `DXGIDebug.dll`；缺失 `D3D12GetDebugInterface` 返回 `0x887A002D`（pitfalls #6，`NV-GPU-0006`）。安装：`Add-WindowsCapability -Online -Name Tools.Graphics.DirectX~~~~0.0.1.0`（需管理员） |

## 关键 API 速查

| 符号 | 头文件 | 说明 |
|---|---|---|
| `D3D12SDKVersion` / `D3D12SDKPath`（exe 导出符号） | 无（约定名） | 运行时按名字 `GetProcAddress` 读；路径相对 exe |
| `D3D12_SDK_VERSION`（621）、`D3D12_PREVIEW_SDK_VERSION`（头里为 723，nova 未用预览运行时） | `d3d12.h` | 头文件版本 |
| `D3D12GetDebugInterface` + `ID3D12Debug`、`ID3D12Debug3::SetEnableGPUBasedValidation` | `d3d12sdklayers.h` | |
| `ID3D12InfoQueue1::RegisterMessageCallback` / `UnregisterMessageCallback` | `d3d12sdklayers.h` | 回调在任意线程；审计期间 `auditing` 标志切换处理 |
| `ID3D12DebugDevice::ReportLiveDeviceObjects` | `d3d12sdklayers.h` | 关机审计 |
| `ID3D12DeviceRemovedExtendedDataSettings1`、`D3D12_DRED_ENABLEMENT_FORCED_ON` | `d3d12sdklayers.h` | 必须在创建设备前设置 |
| `ID3D12DeviceRemovedExtendedData1::GetAutoBreadcrumbsOutput1` / `GetPageFaultAllocationOutput1`、`D3D12_AUTO_BREADCRUMB_NODE1`、`D3D12_AUTO_BREADCRUMB_OP`（报告里只打数字） | `d3d12sdklayers.h` | 数字含义查枚举；例如 DirectStorage 的 GDeflate 元命令是 **36**（见 `directstorage.md`） |
| `D3D12_MESSAGE_ID_RESOURCE_BARRIER_BEFORE_AFTER_MISMATCH` | `d3d12sdklayers.h` | `nv.sl.` 资源这一类被降级为警告 |
| `ID3D12DeviceDumpFile`、DX Dump Files | 1.620.0 新增，`DXDumpFileFormat.h` | nova 未用（DRED 文字报告足够） |

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| `NV-GPU-0006`，`D3D12GetDebugInterface` 返回 `0x887A002D` | 没装 Graphics Tools（pitfalls #6） | 安装可选功能；或 `validation=0`。显式 `validation=1` 时会以退出码 4 失败 |
| `NV-GPU-0006` 且 DLL 就在旁边 | `D3D12SDKVersion` 与 `D3D12Core.dll` 版本不一致，运行时没加载 Agility 的 `d3d12SDKLayers.dll` | 对齐 `main.cpp` 的 621 与包版本；确认 `bin/D3D12/` 有两个 DLL |
| `NV-GPU-0003` 设备被移除 | GPU 挂起/重置（TDR 0x887a0006 等）或页错误 | 读 `.nova/crash/dred-*.txt` 里 "first operation that did NOT complete" 的操作类型和上下文字符串；用 `validation=gbv` 复现 |
| DRED 停在操作类型 36（DirectStorage 的 GDeflate 元命令），或同时有 DLSS-G pacer 的栅栏超时 | 未确认的间歇性挂起（ADR 0018、0019 第 3 条） | 见 `directstorage.md`：`"render": { "vgBackend": "cpu" }` 绕开 |
| 帧时间暴涨后 `0x887a0006` | GDeflate 解压和渲染抢 GPU（pitfalls #54） | 降低 `maxLoadsPerFrame`（32）与 `maxPending`（64） |
| 资源名 `nv.sl.…` 的 `RESOURCE_BARRIER_BEFORE_AFTER_MISMATCH` | Streamline 2.14 内部缓冲区状态记录问题（ADR 0019 第 4 条） | 已降级为警告；不是引擎 bug |
| 描述符表读到白图/GBV 报错 | `MutableSrvUavCbv` 表创建后没 `resizeDescriptorTable`（pitfalls #9） | 创建后调整大小 |
| `NVRHI` 断言 push constants 大小 | 参数块没补到 128 字节（pitfalls #10） | 引擎统一补齐 |
| 编译期两套 `d3d12.h` 冲突/版本不一致 | Windows SDK、Agility（621）、DirectX-Headers（616）三份同守卫的头 | 保持 `nova_agility` 的 `BEFORE`；NVRHI 通过 `<directx/d3d12.h>` 看到的是 616 的头，用到新结构体前先确认它存在（未验证哪些 TU 同时包含两者） |

## 版本相关事实

- 1.621.0 包含的 `D3D12_PREVIEW_SDK_VERSION` 是 723，但**不要**启用预览运行时；NVRHI 的 `NVRHI_D3D12_WITH_DXRCLUSTER` 要求"恰好 1.722 预览"，nova 保持 OFF。
- DirectX-Headers 的 `D3D12_SDK_VERSION` 是 616，落后于运行时 621；两者只在编译期头文件上并存，运行时行为由 `D3D12Core.dll` 621 决定。
- 引擎的 DRED 报告只打操作类型的数字（`D3D12_AUTO_BREADCRUMB_OP` 的值），所以升级 Agility 后要核对数字含义是否变了（已知 36 = DirectStorage GDeflate 元命令，见 ADR 0019）。
- 参考机 NVIDIA 驱动 621.01（`nvrhi/d3d12.h` 的注释提到）；其他驱动上的 Agility 1.621 行为未验证。
- 无允许的验证警告白名单，唯一的过滤是 `nv.sl.` 屏障一类（`device.cpp`），升级 Streamline 或 Agility 后要重新检查是否仍需要。

## 升级检查清单

1. Agility：改 `downloads.json` 的 `agility`（URL 里的版本、`sha256`、`vendor_sha256`，`nova fetch --vendor`）、`VERSIONS.md`（"1.621.0（SDKVersion 621）"）；同时改 `main.cpp` 的 `D3D12SDKVersion` 与 `third_party/CMakeLists.txt` 的 `NOVA_AGILITY_SDK_VERSION`；`tools/nova_tools/cmd_audit.py` 里写死了 "D3D12 Agility SDK 1.621.0" 一行，也要改；写 ADR。
2. 读新版 `README.md` 更新日志：调试层新增/变严的验证规则会让"零验证错误"的验收变红；对照 `nova accept` 的全部阶段（尤其 P1、P7、P9、P10 的零错误项）。
3. DirectX-Headers：升级要与 NVRHI 的期望 tag（`third_party/nvrhi/CMakeLists.txt` 的 `NVRHI_DIRECTX_HEADERS_GIT_TAG`，现为 `v1.717.0-preview`）核对；改 `VERSIONS.md` 一行；`nova build` 零警告。
4. 验证：`nova doctor`（能力检查）、`nova run <项目> validation=gbv`、`nova accept P1`（`inject=device-removed` 触发 `removeDeviceForTest` 并检查 DRED 报告）、`nova package --verify`（`D3D12/D3D12Core.dll` 在包里、`d3d12SDKLayers.dll` 不在）。
5. 同步本文的 `version=`、"版本"、"本文依据"、"版本相关事实"；DRED 操作类型编号有变就更新 `directstorage.md`。
