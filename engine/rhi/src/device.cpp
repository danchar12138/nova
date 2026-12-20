#include "nova/rhi/device.h"

#include <d3d12.h>
#include <d3d12sdklayers.h>
#include <dxgi1_6.h>
#include <nvrhi/validation.h>
#include <wrl/client.h>

#include <atomic>
#include <cstdio>
#include <ctime>
#include <format>
#include <string>

#include "nova/core/log.h"
#include "nova/core/profile.h"

using Microsoft::WRL::ComPtr;

namespace nova::rhi {
namespace {

std::string hresultText(HRESULT hr) {
    return std::format("0x{:08x}", static_cast<uint32_t>(hr));
}

std::string timestamp() {
    std::time_t now = std::time(nullptr);
    std::tm local{};
    localtime_s(&local, &now);
    char buf[32];
    std::strftime(buf, sizeof(buf), "%Y%m%d-%H%M%S", &local);
    return buf;
}

}  // namespace

struct Device::Impl {
    std::string memoryText;   // video memory per segment at the moment the device was removed (the DRED report starts with it)
    DeviceDesc desc;
    ValidationMode effectiveValidation = ValidationMode::Off;
    ComPtr<IDXGIFactory6> factory;
    ComPtr<ID3D12Device> device;
    ComPtr<ID3D12CommandQueue> queue;
    ComPtr<ID3D12Fence> fence;
    HANDLE fenceEvent = nullptr;
    uint64_t fenceValue = 0;
    nvrhi::DeviceHandle nvrhiDevice;
    nvrhi::d3d12::DeviceHandle rawDevice;   // the D3D12 backend without the validation wrapper
    ComPtr<ID3D12InfoQueue1> infoQueue;
    ComPtr<ID3D12DebugDevice> debugDevice;
    DWORD callbackCookie = 0;
    std::atomic<uint32_t> errors{0};
    std::atomic<bool> auditing{false};
    std::atomic<uint32_t> liveObjects{0};
    bool removedReported = false;

    struct NvrhiMessages : nvrhi::IMessageCallback {
        Impl* owner = nullptr;
        void message(nvrhi::MessageSeverity severity, const char* text) override {
            switch (severity) {
                case nvrhi::MessageSeverity::Info:
                    log::debug("nvrhi", "{}", text);
                    break;
                case nvrhi::MessageSeverity::Warning:
                    log::warn(err::GPU_2, "nvrhi", "{}", text);
                    break;
                default:
                    owner->errors.fetch_add(1);
                    log::error(err::GPU_2, "nvrhi", "{}", text);
                    break;
            }
        }
    } nvrhiMessages;

    static void CALLBACK onD3DMessage(D3D12_MESSAGE_CATEGORY, D3D12_MESSAGE_SEVERITY severity, D3D12_MESSAGE_ID id,
                                      LPCSTR description, void* context) {
        auto* self = static_cast<Impl*>(context);
        std::string_view text = description ? description : "";
        if (self->auditing.load()) {
            // ReportLiveDeviceObjects output: "Live ID3D12Xxx at 0x..., Refcount: N". The device itself is still alive on
            // purpose (we hold it to do the audit), and the summary line only repeats the count.
            bool isLive = text.starts_with("Live ");
            bool isDevice = text.find("ID3D12Device") != std::string_view::npos;
            bool isSummary = text.starts_with("Live Objects") || text.starts_with("Live Producer") ||
                             text.find("Summary") != std::string_view::npos;
            log::debug("d3d12", "audit [{}] {}", static_cast<int>(id), text);
            if (isLive && !isDevice && !isSummary) {
                self->liveObjects.fetch_add(1);
                log::warn(err::GPU_2, "d3d12", "live object at shutdown: {}", text);
            }
            return;
        }
        switch (severity) {
            case D3D12_MESSAGE_SEVERITY_CORRUPTION:
            case D3D12_MESSAGE_SEVERITY_ERROR:
                // Streamline 2.14 (DLSS ray reconstruction with a changing render size) creates its internal copy of a guide buffer ('nv.sl.*')
                // in one state and transitions it from another on first use. The resource is the library's own and the driver ignores the stale
                // before-state, so it is reported as a warning and does not count as a validation error of the game.
                if (id == D3D12_MESSAGE_ID_RESOURCE_BARRIER_BEFORE_AFTER_MISMATCH && text.find("'nv.sl.") != std::string_view::npos) {
                    log::warn(err::GPU_2, "d3d12", "[{}] (streamline internal resource) {}", static_cast<int>(id), text);
                    break;
                }
                self->errors.fetch_add(1);
                log::error(err::GPU_2, "d3d12", "[{}] {}", static_cast<int>(id), text);
                break;
            case D3D12_MESSAGE_SEVERITY_WARNING:
                log::warn(err::GPU_2, "d3d12", "[{}] {}", static_cast<int>(id), text);
                break;
            default:
                log::debug("d3d12", "[{}] {}", static_cast<int>(id), text);
                break;
        }
    }

    static std::string narrow(const wchar_t* text) {
        std::string out;
        for (; *text; ++text) out += *text < 0x80 ? static_cast<char>(*text) : '?';
        return out;
    }

    void writeDredReport(const std::filesystem::path& path, HRESULT reason) {
        std::string out = std::format("nova GPU device removed report\nreason: {}\n", hresultText(reason));
        if (!memoryText.empty()) out += memoryText + std::string(1, (char)10);
        ComPtr<ID3D12DeviceRemovedExtendedData1> dred;
        if (SUCCEEDED(device.As(&dred))) {
            D3D12_DRED_AUTO_BREADCRUMBS_OUTPUT1 breadcrumbs{};
            if (SUCCEEDED(dred->GetAutoBreadcrumbsOutput1(&breadcrumbs))) {
                out += "\nauto breadcrumbs (last completed operation per command list):\n";
                int nodeIndex = 0;
                for (const D3D12_AUTO_BREADCRUMB_NODE1* node = breadcrumbs.pHeadAutoBreadcrumbNode; node;
                     node = node->pNext, ++nodeIndex) {
                    uint32_t last = node->pLastBreadcrumbValue ? *node->pLastBreadcrumbValue : 0;
                    out += std::format("  node {}: command list '{}' on queue '{}', {} operations, {} completed\n",
                                       nodeIndex, node->pCommandListDebugNameA ? node->pCommandListDebugNameA : "(unnamed)",
                                       node->pCommandQueueDebugNameA ? node->pCommandQueueDebugNameA : "(unnamed)",
                                       node->BreadcrumbCount, last);
                    // Every operation of a short list; for a long one the first 16 and a window around the first operation that did not complete
                    // (the pass that was running when the GPU hung), with the marker strings the command list recorded.
                    const bool incomplete = last < node->BreadcrumbCount;
                    for (UINT i = 0; i < node->BreadcrumbCount && node->pCommandHistory; ++i) {
                        const bool inWindow = incomplete && i + 12 >= last && i <= last + 12;
                        if (node->BreadcrumbCount > 64 && i >= 16 && !inWindow) continue;
                        std::string context;
                        for (UINT c = 0; c < node->BreadcrumbContextsCount && node->pBreadcrumbContexts; ++c)
                            if (node->pBreadcrumbContexts[c].BreadcrumbIndex == i && node->pBreadcrumbContexts[c].pContextString)
                                context += "  \"" + narrow(node->pBreadcrumbContexts[c].pContextString) + "\"";
                        out += std::format("    op {:>3}: type {}{}{}\n", i, static_cast<int>(node->pCommandHistory[i]), context,
                                           i == last ? "   <-- first operation that did NOT complete" : "");
                    }
                }
                if (nodeIndex == 0) out += "  (no breadcrumb nodes recorded)\n";
            }
            D3D12_DRED_PAGE_FAULT_OUTPUT1 fault{};
            if (SUCCEEDED(dred->GetPageFaultAllocationOutput1(&fault)) && fault.PageFaultVA != 0) {
                out += std::format("\npage fault at GPU virtual address 0x{:x}\n", fault.PageFaultVA);
                for (auto* n = fault.pHeadExistingAllocationNode; n; n = n->pNext)
                    out += std::format("  existing allocation: {} '{}'\n", static_cast<int>(n->AllocationType),
                                       n->ObjectNameA ? n->ObjectNameA : "(unnamed)");
                for (auto* n = fault.pHeadRecentFreedAllocationNode; n; n = n->pNext)
                    out += std::format("  recently freed allocation: {} '{}'\n", static_cast<int>(n->AllocationType),
                                       n->ObjectNameA ? n->ObjectNameA : "(unnamed)");
            }
        } else {
            out += "\nDRED data is not available on this runtime.\n";
        }
        std::error_code ec;
        std::filesystem::create_directories(path.parent_path(), ec);
        if (std::FILE* f = std::fopen(path.string().c_str(), "wb")) {
            std::fwrite(out.data(), 1, out.size(), f);
            std::fclose(f);
        }
    }
};

Device::Device() : impl_(std::make_unique<Impl>()) {}

Device::~Device() {
    if (impl_ && impl_->infoQueue && impl_->callbackCookie != 0) {
        impl_->infoQueue->UnregisterMessageCallback(impl_->callbackCookie);
    }
    if (impl_ && impl_->fenceEvent) {
        CloseHandle(impl_->fenceEvent);
    }
}

Result<std::unique_ptr<Device>> Device::create(const DeviceDesc& desc) {
    NOVA_ZONE("Device::create");
    std::unique_ptr<Device> self(new Device());
    Impl& d = *self->impl_;
    d.desc = desc;
    d.nvrhiMessages.owner = &d;

    HRESULT hr = desc.createFactory ? desc.createFactory(0, &__uuidof(IDXGIFactory6), reinterpret_cast<void**>(d.factory.GetAddressOf()))
                                    : CreateDXGIFactory2(0, IID_PPV_ARGS(&d.factory));
    if (FAILED(hr)) {
        return makeError(err::GPU_1, "CreateDXGIFactory2 failed: " + hresultText(hr));
    }
    ComPtr<IDXGIAdapter1> adapter;
    LUID luid{desc.adapter.luidLow, static_cast<LONG>(desc.adapter.luidHigh)};
    hr = d.factory->EnumAdapterByLuid(luid, IID_PPV_ARGS(&adapter));
    if (FAILED(hr)) {
        return makeError(err::GPU_1, "adapter '" + desc.adapter.name + "' is no longer present: " + hresultText(hr));
    }

    // Debug layer first: it must be enabled before the device exists.
    if (desc.validation != ValidationMode::Off) {
        ComPtr<ID3D12Debug> debug;
        HRESULT debugHr = D3D12GetDebugInterface(IID_PPV_ARGS(&debug));
        if (SUCCEEDED(debugHr)) {
            debug->EnableDebugLayer();
            d.effectiveValidation = ValidationMode::Layer;
            if (desc.validation == ValidationMode::GpuBased) {
                ComPtr<ID3D12Debug3> debug3;
                if (SUCCEEDED(debug.As(&debug3))) {
                    debug3->SetEnableGPUBasedValidation(TRUE);
                    d.effectiveValidation = ValidationMode::GpuBased;
                }
            }
        } else {
            log::warn(err::GPU_6, "d3d12", "validation was requested but the D3D12 debug layer is unavailable "
                                           "(D3D12GetDebugInterface returned {}; is d3d12SDKLayers.dll next to D3D12Core.dll?)",
                      hresultText(debugHr));
        }
    }
    // DRED must also be configured before device creation so that a removed device can be explained afterwards.
    {
        ComPtr<ID3D12DeviceRemovedExtendedDataSettings1> dred;
        if (SUCCEEDED(D3D12GetDebugInterface(IID_PPV_ARGS(&dred)))) {
            dred->SetAutoBreadcrumbsEnablement(D3D12_DRED_ENABLEMENT_FORCED_ON);
            dred->SetPageFaultEnablement(D3D12_DRED_ENABLEMENT_FORCED_ON);
            dred->SetBreadcrumbContextEnablement(D3D12_DRED_ENABLEMENT_FORCED_ON);
        }
    }

    hr = desc.createDevice ? desc.createDevice(adapter.Get(), D3D_FEATURE_LEVEL_12_0, &__uuidof(ID3D12Device), reinterpret_cast<void**>(d.device.GetAddressOf()))
                           : D3D12CreateDevice(adapter.Get(), D3D_FEATURE_LEVEL_12_0, IID_PPV_ARGS(&d.device));
    if (FAILED(hr)) {
        return makeError(err::GPU_1, "D3D12CreateDevice failed: " + hresultText(hr));
    }

    if (desc.onDeviceCreated) desc.onDeviceCreated(d.device.Get());

    if (d.effectiveValidation != ValidationMode::Off) {
        if (SUCCEEDED(d.device.As(&d.infoQueue))) {
            d.infoQueue->RegisterMessageCallback(&Impl::onD3DMessage, D3D12_MESSAGE_CALLBACK_FLAG_NONE, &d,
                                                 &d.callbackCookie);
        }
        d.device.As(&d.debugDevice);
    }

    D3D12_COMMAND_QUEUE_DESC qd{};
    qd.Type = D3D12_COMMAND_LIST_TYPE_DIRECT;
    hr = d.device->CreateCommandQueue(&qd, IID_PPV_ARGS(&d.queue));
    if (FAILED(hr)) {
        return makeError(err::GPU_1, "CreateCommandQueue failed: " + hresultText(hr));
    }
    hr = d.device->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID_PPV_ARGS(&d.fence));
    if (FAILED(hr)) {
        return makeError(err::GPU_1, "CreateFence failed: " + hresultText(hr));
    }
    d.fenceEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);

    nvrhi::d3d12::DeviceDesc nd;
    nd.maxTimerQueries = kTimerSlots * (kPassTimersPerSlot + 1);
    nd.errorCB = &d.nvrhiMessages;
    nd.pDevice = d.device.Get();
    nd.pGraphicsCommandQueue = d.queue.Get();
    // Bindless: shaders index the descriptor heaps directly (SM 6.6 ResourceDescriptorHeap / SamplerDescriptorHeap).
    nd.enableHeapDirectlyIndexed = true;
    nd.shaderResourceViewHeapSize = 65536;
    nd.samplerHeapSize = 2048;
    d.rawDevice = nvrhi::d3d12::createDevice(nd);
    d.nvrhiDevice = d.rawDevice;
    if (!d.nvrhiDevice) {
        return makeError(err::GPU_1, "nvrhi::d3d12::createDevice failed");
    }
    if (d.effectiveValidation != ValidationMode::Off) {
        d.nvrhiDevice = nvrhi::validation::createValidationLayer(d.nvrhiDevice);
    }

    log::info("gpu", "D3D12 device created on '{}' ({} MB), validation={}", desc.adapter.name,
              desc.adapter.dedicatedVramMB,
              d.effectiveValidation == ValidationMode::Off     ? "off"
              : d.effectiveValidation == ValidationMode::Layer ? "layer"
                                                               : "gpu-based");
    return self;
}

nvrhi::IDevice* Device::nvrhi() const { return impl_->nvrhiDevice.Get(); }

bool Device::writeAccelStructDescriptor(uint32_t heapIndex, nvrhi::rt::IAccelStruct* accelStruct) {
    Impl& d = *impl_;
    if (!d.rawDevice || !accelStruct) return false;
    nvrhi::d3d12::IDescriptorHeap* heap = d.rawDevice->getDescriptorHeap(nvrhi::d3d12::DescriptorHeapType::ShaderResourceView);
    if (!heap) return false;
    D3D12_SHADER_RESOURCE_VIEW_DESC view{};
    view.ViewDimension = D3D12_SRV_DIMENSION_RAYTRACING_ACCELERATION_STRUCTURE;
    view.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    view.RaytracingAccelerationStructure.Location = accelStruct->getDeviceAddress();
    const UINT increment = d.device->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
    for (ID3D12DescriptorHeap* h : {heap->getHeap(), heap->getShaderVisibleHeap()}) {
        if (!h) continue;
        D3D12_CPU_DESCRIPTOR_HANDLE cpu = h->GetCPUDescriptorHandleForHeapStart();
        cpu.ptr += static_cast<SIZE_T>(heapIndex) * increment;
        d.device->CreateShaderResourceView(nullptr, &view, cpu);
    }
    return true;
}
ID3D12Device* Device::native() const { return impl_->device.Get(); }
ID3D12CommandQueue* Device::graphicsQueue() const { return impl_->queue.Get(); }
IDXGIFactory6* Device::factory() const { return impl_->factory.Get(); }
const platform::AdapterInfo& Device::adapter() const { return impl_->desc.adapter; }
ValidationMode Device::validation() const { return impl_->effectiveValidation; }

uint64_t Device::signalFence() {
    uint64_t value = ++impl_->fenceValue;
    impl_->queue->Signal(impl_->fence.Get(), value);
    return value;
}

void Device::waitForFence(uint64_t value) {
    if (impl_->fence->GetCompletedValue() >= value) {
        return;
    }
    impl_->fence->SetEventOnCompletion(value, impl_->fenceEvent);
    // Bounded wait: a hung GPU must not hang the process forever (the TDR / device-removed path takes over).
    WaitForSingleObject(impl_->fenceEvent, 10000);
}

void Device::waitIdle() {
    waitForFence(signalFence());
}

std::string Device::videoMemoryReport() const {
    ComPtr<IDXGIAdapter1> adapter;
    LUID luid{impl_->desc.adapter.luidLow, static_cast<LONG>(impl_->desc.adapter.luidHigh)};
    ComPtr<IDXGIAdapter3> adapter3;
    if (FAILED(impl_->factory->EnumAdapterByLuid(luid, IID_PPV_ARGS(&adapter))) || FAILED(adapter.As(&adapter3))) return "video memory: unavailable";
    std::string out = "video memory (this process):";
    for (auto [group, name] : {std::pair{DXGI_MEMORY_SEGMENT_GROUP_LOCAL, "local (VRAM)"}, std::pair{DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL, "non-local (system memory)"}}) {
        DXGI_QUERY_VIDEO_MEMORY_INFO info{};
        if (SUCCEEDED(adapter3->QueryVideoMemoryInfo(0, group, &info)))
            out += std::format(" {}: usage {} MB, budget {} MB;", name, info.CurrentUsage >> 20, info.Budget >> 20);
    }
    return out;
}

uint64_t Device::videoMemoryUsageMB() const {
    ComPtr<IDXGIAdapter1> adapter;
    LUID luid{impl_->desc.adapter.luidLow, static_cast<LONG>(impl_->desc.adapter.luidHigh)};
    if (FAILED(impl_->factory->EnumAdapterByLuid(luid, IID_PPV_ARGS(&adapter)))) {
        return 0;
    }
    ComPtr<IDXGIAdapter3> adapter3;
    DXGI_QUERY_VIDEO_MEMORY_INFO info{};
    if (FAILED(adapter.As(&adapter3)) ||
        FAILED(adapter3->QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &info))) {
        return 0;
    }
    return info.CurrentUsage / (1024 * 1024);
}

uint64_t Device::videoMemoryBudgetMB() const {
    ComPtr<IDXGIAdapter1> adapter;
    LUID luid{impl_->desc.adapter.luidLow, static_cast<LONG>(impl_->desc.adapter.luidHigh)};
    if (FAILED(impl_->factory->EnumAdapterByLuid(luid, IID_PPV_ARGS(&adapter)))) {
        return 0;
    }
    ComPtr<IDXGIAdapter3> adapter3;
    DXGI_QUERY_VIDEO_MEMORY_INFO info{};
    if (FAILED(adapter.As(&adapter3)) ||
        FAILED(adapter3->QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &info))) {
        return 0;
    }
    return info.Budget / (1024 * 1024);
}

uint32_t Device::validationErrorCount() const { return impl_->errors.load(); }

bool Device::checkDeviceRemoved(std::filesystem::path* reportPath) {
    HRESULT reason = impl_->device->GetDeviceRemovedReason();
    if (reason == S_OK) {
        return false;
    }
    if (!impl_->removedReported) {
        impl_->removedReported = true;
        std::filesystem::path path = impl_->desc.crashDir / ("dred-" + timestamp() + ".txt");
        impl_->memoryText = videoMemoryReport();
        impl_->writeDredReport(path, reason);
        std::error_code ec;
        path = std::filesystem::absolute(path, ec);
        log::error(err::GPU_3, "gpu", "device removed, reason {}; DRED report: {}", hresultText(reason), path.string());
        if (reportPath) *reportPath = path;
    }
    return true;
}

void Device::removeDeviceForTest() {
    ComPtr<ID3D12Device5> device5;
    if (SUCCEEDED(impl_->device.As(&device5))) {
        device5->RemoveDevice();
    }
}

ShutdownReport Device::shutdown() {
    Impl& d = *impl_;
    ShutdownReport report;
    if (d.nvrhiDevice) {
        waitIdle();
        d.nvrhiDevice->runGarbageCollection();
    }
    d.nvrhiDevice = nullptr;
    d.fence.Reset();
    d.queue.Reset();
    if (d.debugDevice) {
        d.auditing.store(true);
        d.debugDevice->ReportLiveDeviceObjects(D3D12_RLDO_DETAIL | D3D12_RLDO_IGNORE_INTERNAL);
        d.auditing.store(false);
        report.audited = true;
    }
    report.liveObjects = d.liveObjects.load();
    report.validationErrors = d.errors.load();
    return report;
}

}  // namespace nova::rhi
