# rhi：D3D12 设备与交换链

层级 3，依赖 core、platform。头文件在 `engine/rhi/include/nova/rhi/`。

## 设备（`device.h`）

`Device::create(DeviceDesc)` 在选定的适配器上创建 D3D12 设备并包上 NVRHI：

- **Agility SDK**：`main.cpp` 导出 `D3D12SDKVersion=621` 与 `D3D12SDKPath=".\\D3D12\\"`，`D3D12Core.dll` 和（非 Shipping）`d3d12SDKLayers.dll` 由构建后步骤复制到 `bin/D3D12/`。
- **验证模式** `ValidationMode`：`Off`、`Layer`（调试层 + NVRHI 验证层）、`GpuBased`（再加 GPU-based validation）。`Device::validation()` 返回**实际生效**的模式。调试层不可用时设备以 Off 继续并写 `NV-GPU-0006` 警告；`nova run validation=1` 显式请求时 `app` 层会以退出码 4 失败，而不是假装做过验证。
- **调试层的环境依赖**：`d3d12SDKLayers.dll` 运行时会加载系统的 `DXGIDebug.dll`，它来自 Windows 可选功能 **Graphics Tools**。没有它 `D3D12GetDebugInterface` 返回 `0x887A002D`（`DXGI_ERROR_SDK_COMPONENT_MISSING`）。
- **审计**：调试层的信息队列回调统计 error/corruption 条数；`shutdown()` 调用 `ReportLiveDeviceObjects` 并统计存活对象，返回 `ShutdownReport{validationErrors, liveObjects, audited}`。
- **设备移除**：`checkDeviceRemoved()` 发现 `DXGI_ERROR_DEVICE_REMOVED` 时写 `<crashDir>/dred-<时间戳>.txt`（DRED 自动面包屑与页错误信息，ADR 0003 用 DRED 代替 Aftermath），并返回 `NV-GPU-0003`。`removeDeviceForTest()` 供验收注入。
- 围栏辅助、`videoMemoryUsageMB()`（DXGI 显存预算查询）。
- **块压缩纹理格式**：GPU 层（`engine/gpu`，经 NVRHI）的格式名 `bc1unorm/bc1srgb`、`bc3unorm/bc3srgb`、`bc4unorm`、`bc5unorm`、`bc7unorm/bc7srgb`。只能 `Sampled | CopyDst`（带 Storage/RenderTarget 的创建报 `NV-GPU-0007`）。上传走 `writeTexture`，行距按块行算（`ceil(宽/4) × 每块字节`，传 0 即可），D3D12 的 `GetCopyableFootprints` 处理对齐；各级大小 `ceil(w/4)×ceil(h/4)×块字节`，1×1、2×2 的小 mip 也占一个块。`writeTexture` 的数据短于该级所需字节时跳过并记 `NV-GPU-0007`，不再越界读。调试层和 GPU-based validation 下跑 06/08/14 示例是干净的（见 ADR 0024）。

## 交换链（`swapchain.h`）

翻转模型（`FLIP_DISCARD`）、RGBA8（HDR 时 RGBA16F，P1 只做能力检测与可选 HDR 目标）、支持撕裂（`ALLOW_TEARING`，vsync=0 时用）。后备缓冲被包装成 NVRHI 纹理。`present` 在设备移除时返回 `NV-GPU-0003`。
