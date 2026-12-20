#pragma once

// D3D12 device on top of NVRHI (PLAN section 12.4): Agility SDK, debug layer / GPU-based validation routed into the
// JSONL log, DRED device-removed reports, frame fence, and live-object accounting for the clean-exit check.

#include <nvrhi/d3d12.h>
#include <nvrhi/nvrhi.h>

#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>

#include "nova/core/result.h"
#include "nova/platform/adapter.h"

struct ID3D12Device;
struct ID3D12CommandQueue;
struct IDXGIFactory6;
struct IUnknown;

namespace nova::rhi {

// Each timer slot retains its queries across frames. Include one whole-frame query per slot.
inline constexpr uint32_t kTimerSlots = 3;
inline constexpr uint32_t kPassTimersPerSlot = 256;

enum class ValidationMode {
    Off,
    Layer,      // D3D12 debug layer
    GpuBased,   // debug layer + GPU-based validation (slow)
};

/// Entry points that create the DXGI factory and the D3D12 device. A layer that proxies D3D12/DXGI (NVIDIA Streamline's
/// interposer) passes its own exports here; null means the system's.
using CreateFactoryFn = long(__stdcall*)(unsigned int flags, const void* riid, void** factory);
using CreateDeviceFn = long(__stdcall*)(IUnknown* adapter, int featureLevel, const void* riid, void** device);

struct DeviceDesc {
    platform::AdapterInfo adapter;
    CreateFactoryFn createFactory = nullptr;
    CreateDeviceFn createDevice = nullptr;
    /// Called right after the D3D12 device exists, before any other call is made on it (Streamline's slSetD3DDevice must come first).
    std::function<void(ID3D12Device*)> onDeviceCreated;
    ValidationMode validation = ValidationMode::Off;
    /// DRED reports and other GPU crash files are written here.
    std::filesystem::path crashDir;
};

/// Result of the clean-shutdown audit.
struct ShutdownReport {
    bool audited = false;           // false if the debug layer was off, so nothing could be counted
    uint32_t liveObjects = 0;       // D3D12 objects still alive after all engine resources were released
    uint32_t validationErrors = 0;  // D3D12 error/corruption messages seen during the whole run
};

class Device {
public:
    static Result<std::unique_ptr<Device>> create(const DeviceDesc& desc);
    ~Device();
    Device(const Device&) = delete;
    Device& operator=(const Device&) = delete;

    nvrhi::IDevice* nvrhi() const;
    /// Writes the shader resource view of a top level acceleration structure into slot `heapIndex` of the bindless resource heap.
    /// NVRHI's validation layer refuses acceleration structures in mutable bindless tables (the backend itself handles them), so the
    /// view is created directly: both the CPU and the shader visible copy of the heap.
    bool writeAccelStructDescriptor(uint32_t heapIndex, nvrhi::rt::IAccelStruct* accelStruct);
    ID3D12Device* native() const;
    ID3D12CommandQueue* graphicsQueue() const;
    IDXGIFactory6* factory() const;
    const platform::AdapterInfo& adapter() const;
    ValidationMode validation() const;

    /// Signals the frame fence on the graphics queue and returns the value that marks "all work so far is done".
    uint64_t signalFence();
    /// Blocks until the fence reaches `value`.
    void waitForFence(uint64_t value);
    /// Blocks until the GPU is idle.
    void waitIdle();

    /// Video memory the process currently uses on this adapter, in MB (0 if the query fails).
    uint64_t videoMemoryUsageMB() const;
    /// Usage and budget of this process in the local (VRAM) and non-local (system memory) segment groups, as one line of text.
    std::string videoMemoryReport() const;
    /// Video memory the OS lets this process use right now, in MB (DXGI budget; 0 if the query fails). It shrinks when other programs need memory.
    uint64_t videoMemoryBudgetMB() const;

    /// Number of D3D12 error/corruption messages reported so far (debug layer only).
    uint32_t validationErrorCount() const;

    /// Returns true if the device was removed or reset. The first time, writes a DRED report to the crash directory.
    /// `reportPath` receives the report location.
    bool checkDeviceRemoved(std::filesystem::path* reportPath = nullptr);
    /// Test hook: removes the device so the next present reports DXGI_ERROR_DEVICE_REMOVED.
    void removeDeviceForTest();

    /// Releases the NVRHI device, queue and fence, then audits what D3D12 still considers alive. Call after every
    /// resource created from this device (swap chain, textures, command lists) has been released.
    ShutdownReport shutdown();

private:
    Device();
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::rhi
