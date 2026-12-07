<!-- nova-third-party: row="NVRHI" version="main" -->
# NVRHI（NVIDIA 的渲染硬件接口：包住 D3D12，提供资源、命令列表、状态跟踪和绑定）

| 项 | 内容 |
|---|---|
| 版本 | main（无发布标签），提交 `648f745142a929a1a61c91799a3be1f6969bbcf8`（`git log -1` 在 `third_party/nvrhi` 里显示提交日期 2026-11-12）；`third_party/nvrhi/CMakeLists.txt` 里 `project(nvrhi VERSION 1.0.0)`，无独立版本号可引用 |
| 锁定位置 | git 子模块 `third_party/nvrhi`（`.gitmodules`，提交哈希在 `third_party/VERSIONS.md` 第三列）。lint 的版本核对只比对 VERSIONS.md 第二列，所以 marker 的 `version="main"` 取自“main（无发布标签）”；真正的锁定是提交哈希，升级时必须同时改 VERSIONS.md 第三列和本文 |
| 本文依据 | `third_party/nvrhi/include/nvrhi/{nvrhi.h,d3d12.h,validation.h}`、`third_party/nvrhi/doc/ProgrammingGuide.md`、`third_party/nvrhi/src/d3d12/{d3d12-device,d3d12-commandlist,d3d12-resource-bindings}.cpp`、`src/validation/validation-{device,commandlist}.cpp`、`third_party/nvrhi/CMakeLists.txt`；`third_party/CMakeLists.txt`（NVRHI 段）、`engine/rhi/src/{device,swapchain}.cpp`、`engine/gpu/src/gpu.cpp`、`engine/app/src/frame_renderer.cpp`、`engine/render/src/{streamline,fsr,nrd}.cpp` |
| 许可 | MIT（NVIDIA，`third_party/nvrhi/LICENSE.txt`） |
| 引擎里的位置 | `engine/rhi/`（`Device::create` 创建 D3D12 设备并包上 NVRHI；`SwapChain`）、`engine/gpu/`（`Gpu`：全部资源、管线、命令流、bindless 表）、`engine/app/src/frame_renderer.cpp`（命令列表、计时器、提交）、`engine/render/src/{streamline,fsr,nrd}.cpp`（向 NVRHI 命令列表里插入原生 D3D12 调用） |

## 它在 nova 里做什么

NVRHI 是引擎和 D3D12 之间唯一的资源层：所有缓冲、纹理、管线、加速结构、描述符表、命令列表都是 NVRHI 对象；脚本侧只拿到 `Gpu` 发的不透明 `Id`（见 [gpu.md](../architecture/gpu.md)、[rhi.md](../architecture/rhi.md)）。只启用 D3D12 后端，不用 Vulkan、RTXMU、Aftermath、NVAPI（ADR 0003：`NVRHI_WITH_VULKAN=OFF`，`NVRHI_FETCH_DIRECTX_HEADERS=OFF`，DirectX-Headers 由子模块提供）。

## 引擎怎么接它（调用链）

1. 构建：`third_party/CMakeLists.txt` 在 `add_subdirectory(nvrhi EXCLUDE_FROM_ALL)` 之前强制 `NVRHI_WITH_VULKAN=OFF`、`NVRHI_WITH_DX12=ON`、`NVRHI_WITH_VALIDATION=ON`、`NVRHI_WITH_RTXMU=OFF`、`NVRHI_WITH_AFTERMATH=OFF`、`NVRHI_WITH_NVAPI=OFF`、`NVRHI_FETCH_DIRECTX_HEADERS=OFF`、`NVRHI_BUILD_SHARED=OFF`、`NVRHI_INSTALL=OFF`；`engine/rhi` 链接 `nvrhi nvrhi_d3d12`。
2. 设备：`rhi::Device::create`（`engine/rhi/src/device.cpp`）自己创建 `ID3D12Device`、一条直接队列和围栏，再 `nvrhi::d3d12::createDevice(DeviceDesc)`：`enableHeapDirectlyIndexed = true`、`shaderResourceViewHeapSize = 65536`、`samplerHeapSize = 2048`（NVRHI 默认 16384/1024）；验证模式不是 Off 时 `nvrhi::validation::createValidationLayer(device)` 再包一层，`Device::nvrhi()` 返回的是这层包装，`rawDevice` 保留未包装的 D3D12 设备（用于 `getDescriptorHeap`）。NVRHI 的消息回调 `NvrhiMessages`：Info→debug 日志、Warning→`NV-GPU-0002` 警告、其余计入验证错误。
3. 后备缓冲：`createHandleForNativeTexture(ObjectTypes::D3D12_Resource, …)`（`swapchain.cpp`），初始状态 `Present`。
4. Gpu 层：`Gpu::create` 建 `BindlessLayoutDesc{MutableSrvUavCbv, 32768}` 和 `{MutableSampler, 512}`，各 `createDescriptorTable` 后立刻 `resizeDescriptorTable(table, 容量, false)`（pitfalls 9）；管线绑定布局固定 `[pushSet, resourceTable, samplerTable]`，push constants 128 字节（`kMaxParamBytes`）。资源创建一律 `keepInitialState = true`；缓冲/纹理在表里占的槽用 `writeDescriptorTable(BindingSetItem::{Texture_SRV,Texture_UAV,StructuredBuffer_SRV,RawBuffer_UAV,Sampler…})`；对外给着色器的下标是 `resourceBase + 槽`（`getFirstDescriptorIndexInHeap()`）。
5. 命令：`Gpu::execute(frame, cmd, …)` 在 `FrameRenderer::render` 里于 `cmd->open()` 与 `close()` 之间调用；每次 dispatch/draw 先 `transition(reads, writes)`（`setTextureState/setBufferState/setAccelStructState` + `commitBarriers`），再 `setComputeState/setGraphicsState/setMeshletState`，`setParams` 把参数块补零到 128 字节后 `setPushConstants`（pitfalls 10）。
6. 光追：`createAccelStruct`（BLAS 三角形几何，`PreferFastTrace`，`allowUpdate` 才加 `AllowUpdate`；TLAS 指定 `topLevelMaxInstances`）；`buildBottomLevelAccelStruct`/`buildTopLevelAccelStruct`（update 时 `PerformUpdate`）；BLAS 的顶点/索引缓冲先转到 `AccelStructBuildInput`。TLAS 的 SRV 描述符不是 `writeDescriptorTable` 写的，而是 `Device::writeAccelStructDescriptor` 手动写进 `rawDevice->getDescriptorHeap(ShaderResourceView)` 的两张堆（CPU 与 shader-visible）；为什么不用 NVRHI 自己的 `ResourceType::RayTracingAccelStruct` 路径：未验证。
7. 原生 D3D12 命令：`streamline.cpp`、`fsr.cpp`、`nrd.cpp` 用 `cmd->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList)` 取原生命令列表，调用前先 `setTextureState+commitBarriers`，调用后 `Gpu::execute` 的 `CmdNative` 分支执行 `cmd->clearState()`（pitfalls 24）。
8. 计时：`createTimerQuery`/`beginTimerQuery`/`endTimerQuery`/`pollTimerQuery`/`getTimerQueryTime`/`resetTimerQuery`；逐 pass 计时让相邻 pass 首尾相接（pitfalls 17）。收尾 `runGarbageCollection()` 每帧调用。

## 开关与参数（nova.json / 命令行 / CMake 选项 / 宏）

| 名称 | 默认 | 效果 |
|---|---|---|
| `validation=0|1|gbv`（`nova run`） | Debug 配置为 1，其余 0 | Off / `Layer`（D3D12 调试层 + NVRHI 验证层）/ `GpuBased`（再加 GPU-based validation）；`Device::validation()` 报告实际生效的模式，显式请求而调试层不可用时进程退出码 4（pitfalls 6、8，NV-GPU-0006） |
| CMake `NVRHI_WITH_VALIDATION` | ON | 编译 `nvrhi/validation.h` 的验证层；引擎在运行时按 `validation=` 决定是否包 |
| CMake `NVRHI_WITH_DX12` / `_VULKAN` | ON / OFF | 只保留 D3D12 |
| CMake `NVRHI_WITH_RTXMU` | OFF | 开了才有 BLAS 压缩；nova 不做 BLAS 压缩（ADR 0012 第 6 条） |
| `DeviceDesc.enableHeapDirectlyIndexed` | nova 设 true | NVRHI 只在设备支持 Resource Binding Tier 3 且 Shader Model ≥ 6.6 时才真的启用（`d3d12-device.cpp`），否则 root signature 没有 `*_HEAP_DIRECTLY_INDEXED` 标志，bindless 失效 |
| `DeviceDesc.shaderResourceViewHeapSize` / `samplerHeapSize` | nova：65536 / 2048 | 引擎的资源表 32768、采样器表 512 都从这两张堆里分 |
| `BufferDesc.keepInitialState` | nova：始终 true | 命令列表假定资源进入时处于 `initialState`、结束时还原（见状态跟踪） |
| `BufferUsage.Streaming` | 关 | 缓冲初始状态为 `Common`，给 DirectStorage 写入用（pitfalls 49） |
| `TextureDesc.initialState` | 由用途推出 | `initialStateFor`：Sampled→ShaderResource，Storage→UnorderedAccess，RenderTarget，DepthStencil→DepthWrite，否则 CopyDest |

## 关键 API 速查

- 设备：`nvrhi::d3d12::createDevice`（`d3d12.h`）、`nvrhi::validation::createValidationLayer`（`validation.h`）、`IDevice::{createBuffer,createTexture,createCommandList,executeCommandList,runGarbageCollection,queryFeatureSupport(Feature::RayTracingAccelStruct|RayQuery),createAccelStruct}`（`nvrhi.h`）。
- 描述符表：`createBindlessLayout`、`createDescriptorTable`、`resizeDescriptorTable(table, newSize, keepContents = true)`、`writeDescriptorTable(table, BindingSetItem)`、`IDescriptorTable::getFirstDescriptorIndexInHeap()`；`ResourceType::None` 写空描述符（采样器表不能写 None）。
- 状态：`ICommandList::{setTextureState,setBufferState,setAccelStructState,commitBarriers,clearState,setEnableAutomaticBarriers,beginTrackingTextureState,setPermanentTextureState}`；`ResourceStates::{ShaderResource,UnorderedAccess,AccelStructRead,AccelStructBuildInput,CopyDest,Present,Common}`。
- 命令：`setComputeState/dispatch/dispatchIndirect`、`setGraphicsState`、`setMeshletState/dispatchMesh/dispatchMeshIndirect`、`setPushConstants(data, byteSize)`、`writeBuffer`、`writeTexture(dest, slice, mip, data, rowPitch)`、`clearTextureFloat/UInt`、`clearDepthStencilTexture`、`copyTexture`、`copyBuffer`。
- 原生互操作：`getNativeObject(ObjectTypes::D3D12_Resource | D3D12_GraphicsCommandList)`、`d3d12::IDevice::getDescriptorHeap`。

## 常见现象 → 原因 → 怎么办

| 现象 | 原因 | 办法 |
|---|---|---|
| 着色器读到白图或未初始化描述符，GBV 报错，写描述符却不报错 | 新建的 `MutableSrvUavCbv`/`MutableSampler` 表容量为 0，`writeDescriptorTable` 在 `slot >= capacity` 时直接返回 false（pitfalls 9；`d3d12-resource-bindings.cpp`） | 创建后立刻 `resizeDescriptorTable(table, 容量, false)`；检查返回值 |
| NVRHI 断言 `byteSize == pushConstantByteSize` | push constants 大小与根签名里声明的不一致（`d3d12-commandlist.cpp` 的 `assert`；pitfalls 10） | 一律补零到 `kMaxParamBytes = 128` 再 `setPushConstants` |
| 偶发 `DXGI_ERROR_DEVICE_HUNG`，`validation=gbv` 报 "Descriptor type doesn't match shader register type" | 读写缓冲传了 SRV 下标，描述符表不跟踪状态，图也没放 UAV 屏障（pitfalls 19）；NVRHI 文档明说描述符表不保持强引用、不自动放屏障 | 参数里传 `.uav`；只经堆下标读的资源用“touch”参数绑定一次（pitfalls 46） |
| 调用 Streamline/FidelityFX 后资源状态错乱、验证层报错 | 原生命令绕过了 NVRHI 的状态缓存（pitfalls 24） | 调用前 `setTextureState`+`commitBarriers`，调用后 `clearState()`；`nv.sl.*` 内部资源的前后状态不一致只当警告（ADR 0018 已知问题 1） |
| 验证层 "rowPitch is 0 but dest has multiple rows" | `writeTexture` 的 `rowPitch=0`（紧密排列）直接传给了 NVRHI（pitfalls 30；`validation-commandlist.cpp` 第 324 行附近） | GPU 层按 mip 宽度换算 `rowPitch` 再提交 |
| 蒙皮/形变网格的光追结果不更新或 TLAS 每帧重建 | BLAS 没带 `AllowUpdate`，或 TLAS 实例布局变了（pitfalls 59、72）；NVRHI 不允许 AS 重建到超过创建时容量 | 需要 refit 的 BLAS 用 `allowUpdate` 创建；实例集常变的物体设 `mesh.traced = false` |
| DirectStorage 写入的缓冲被调试层报状态错误 | 写入时缓冲不在 COMMON（pitfalls 49） | 缓冲带 `BufferUsage.Streaming` |
| `NV-GPU-0002` 大量出现 | NVRHI 的 Warning/Error 回调与 D3D12 调试层消息都归这个码 | 看日志 `nvrhi`/`d3d12` 来源；`nova run … validation=1` 复现 |
| 同一帧销毁的资源被已录制的命令引用 | 描述符槽复用太早（pitfalls 20、29） | 槽按 `currentFrame + 1` 退役；`findRetired` 让已释放对象在退役窗口内仍可解析 |

## 排查清单（GPU 资源与验证）

1. 先开验证：`nova run <项目> validation=1`，怀疑描述符/状态问题再用 `validation=gbv`（GPU-based，慢）；报告里 `validation` 是实际生效的模式，调试层缺失（缺 Windows 的 Graphics Tools，`DXGIDebug.dll`）时显式请求会以退出码 4 结束。
2. 日志来源判断：`nvrhi` 是 NVRHI 自己的消息（含验证层），`d3d12` 是 D3D12 调试层/审计；两者都用 `NV-GPU-0002`，`live object at shutdown` 是退出审计的存活对象。
3. 设备被移除（`NV-GPU-0003`）：看 `<项目>/.nova/crash/dred-<时间戳>.txt`（DRED 面包屑与页错误，开头带显存分段）；已知 DirectStorage 的 GDeflate 元命令挂起可用 `"render": { "vgBackend": "cpu" }` 规避（ADR 0019 第 3 条，根因未确认）。
4. 资源泄漏：脚本对象未 `dispose()` 会报 `NV-LEAK-0001`；NVRHI 对象由 `RefCountPtr` 管理，帧末 `runGarbageCollection()` 才真正回收已完成的命令列表占用。
5. 每帧 pass 的 GPU 耗时来自 NVRHI 计时查询，`nova bench` 的 pass 表直接读它。

## 版本相关事实

- 这是未打标签的 `main`：API 随提交变化。该提交的 `ResourceStates` 已含 `AccelStructBuildBlas`、`OpacityMicromapWrite/BuildInput`、`ConvertCoopVecMatrixInput/Output`（`nvrhi.h`），`d3d12::DeviceDesc` 有 `enableRayTracingValidation`（需要 NVAPI，nova 关闭）、`logBufferLifetime`、Enhanced Barriers 选项（nova 未用）。
- `CMakeLists.txt` 里 `NVRHI_D3D12_WITH_DXR12_OPACITY_MICROMAP`、`NVRHI_D3D12_WITH_DXRCLUSTER` 默认 OFF，nova 不开。
- 编程指南明确：描述符表“不保持强引用，也不自动放屏障”；push constants 上限 128 字节，在 DX12 上就是 root constants；DXR 1.1 光线查询通过把加速结构绑定到任意着色器阶段支持（本引擎用 `RayQuery`，没有着色器表和光追管线）。
- `keepInitialState`：命令列表假定资源进入时处于 `initialState`，并在末尾恢复；这是 nova 能跨命令列表安全使用资源的前提（`ProgrammingGuide.md` 的“State Tracking and Barriers”）。
- 验证层是包装设备：传给底层的资源要经过 `unwrapResource`；nova 对 `rawDevice` 的直接访问（TLAS 描述符、`getDescriptorHeap`）因此绕过了验证层。
- 没有 BLAS 压缩（需要 RTXMU）。

## 升级检查清单

1. `git -C third_party/nvrhi fetch && git checkout <提交>`，在主仓库提交子模块指针；同步 `third_party/VERSIONS.md` 的 NVRHI 行（第三列提交哈希；第二列保持包含 `main`，否则要同时改本文 marker）、本文“版本”行与提交日期。
2. 先看 `third_party/nvrhi/CMakeLists.txt` 有没有新增选项会触发联网（FetchContent）；`third_party/CMakeLists.txt` 的强制选项要补上。DirectX-Headers 版本（`NVRHI_DIRECTX_HEADERS_GIT_TAG` 默认 v1.717.0-preview）要与 `third_party/directx-headers` 子模块一致。
3. 编译 `engine/rhi`、`engine/gpu`、`engine/render`（`/W4 /WX`，接口变化会直接报错）；重点对照：`DeviceDesc` 字段、`BindlessLayoutDesc::LayoutType`、`resizeDescriptorTable` 语义、`rt::` 命名空间、`ResourceStates` 枚举。
4. 验收：`nova test`（含黄金图）、`nova run examples/<光追示例> validation=gbv`（零验证错误）、`nova accept P1`（设备、验证审计、DRED）、`nova accept P9`/`P10`（TLAS 原地更新、蒙皮 refit）、`nova bench` 的 pass 计时。
5. 重新检查 pitfalls 9、10、19、24、30、46、49、59 对应的行为是否仍成立；特别是 `resizeDescriptorTable(…, false)` 之后的容量、`writeDescriptorTable` 对 `RayTracingAccelStruct` 的处理（也许可以删掉 `writeAccelStructDescriptor`）。
6. 写 ADR（升级依赖必须）。
