#include "nova/render/fsr.h"

#include <d3d12.h>
#include <windows.h>

#include <algorithm>
#include <cfloat>
#include <format>

#include "nova/core/clock.h"
#include "nova/core/log.h"

// FidelityFX ffx-api headers (third_party/_downloads/fidelityfx). Only the typed structures are used: the entry points are
// resolved from the loader DLL at run time.
#include <dx12/ffx_api_dx12.h>
#include <ffx_upscale.h>

namespace nova::render {

struct Fsr::Impl {
    HMODULE module = nullptr;
    PfnFfxCreateContext createContext = nullptr;
    PfnFfxDestroyContext destroyContext = nullptr;
    PfnFfxDispatch dispatch = nullptr;
    rhi::Device* device = nullptr;
    ffxContext context = nullptr;
    uint32_t outW = 0, outH = 0;
    uint64_t lastNs = 0;
    std::string version;

    void destroy() {
        if (context && destroyContext) {
            device->waitIdle();
            destroyContext(&context, nullptr);
        }
        context = nullptr;
    }
};

Fsr::Fsr() : impl_(std::make_unique<Impl>()) {}

Fsr::~Fsr() {
    if (!impl_) return;
    impl_->destroy();
    if (impl_->module) FreeLibrary(impl_->module);
}

const std::string& Fsr::version() const { return impl_->version; }

Result<std::unique_ptr<Fsr>> Fsr::create(const std::filesystem::path& dllDir, rhi::Device& device) {
    std::unique_ptr<Fsr> self(new Fsr());
    Impl& d = *self->impl_;
    d.device = &device;
    const std::filesystem::path dll = dllDir / "amd_fidelityfx_loader_dx12.dll";
    d.module = LoadLibraryExW(dll.c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
    if (!d.module) {
        return makeError(err::UPSCALE_1, std::format("cannot load {} (error {}): FSR is not available", dll.string(), GetLastError()));
    }
    d.createContext = reinterpret_cast<PfnFfxCreateContext>(GetProcAddress(d.module, "ffxCreateContext"));
    d.destroyContext = reinterpret_cast<PfnFfxDestroyContext>(GetProcAddress(d.module, "ffxDestroyContext"));
    d.dispatch = reinterpret_cast<PfnFfxDispatch>(GetProcAddress(d.module, "ffxDispatch"));
    if (!d.createContext || !d.destroyContext || !d.dispatch) {
        return makeError(err::UPSCALE_1, "the FidelityFX loader DLL does not export the ffx-api entry points");
    }
    d.version = std::format("{}.{}.{}", FFX_UPSCALER_VERSION_MAJOR, FFX_UPSCALER_VERSION_MINOR, FFX_UPSCALER_VERSION_PATCH);
    return self;
}

float Fsr::ratio(UpscaleQuality quality) {
    switch (quality) {
        case UpscaleQuality::UltraQuality: return 1.3f;
        case UpscaleQuality::Quality: return 1.5f;
        case UpscaleQuality::Balanced: return 1.7f;
        case UpscaleQuality::Performance: return 2.0f;
        case UpscaleQuality::UltraPerformance: return 3.0f;
        default: return 1.0f;
    }
}

Result<void> Fsr::dispatch(nvrhi::ICommandList* cmd, const FrameInputs& in) {
    Impl& d = *impl_;
    if (!in.color || !in.depth || !in.motion || !in.output) return makeError(err::UPSCALE_2, "FSR needs color, depth, motion vectors and an output");
    auto native = [](nvrhi::ITexture* t) { return static_cast<ID3D12Resource*>(t->getNativeObject(nvrhi::ObjectTypes::D3D12_Resource).pointer); };
    auto fail = [](const char* what, ffxReturnCode_t code) {
        return makeError(err::UPSCALE_2, std::format("FidelityFX {} failed (ffx return code {})", what, code));
    };

    if (d.context && (d.outW != in.outputWidth || d.outH != in.outputHeight)) d.destroy();
    if (!d.context) {
        ffxCreateBackendDX12Desc backend{};
        backend.header.type = FFX_API_CREATE_CONTEXT_DESC_TYPE_BACKEND_DX12;
        backend.device = d.device->native();
        ffxCreateContextDescUpscale create{};
        create.header.type = FFX_API_CREATE_CONTEXT_DESC_TYPE_UPSCALE;
        create.header.pNext = &backend.header;
        create.flags = FFX_UPSCALE_ENABLE_HIGH_DYNAMIC_RANGE | FFX_UPSCALE_ENABLE_DEPTH_INVERTED | FFX_UPSCALE_ENABLE_DEPTH_INFINITE |
                       FFX_UPSCALE_ENABLE_AUTO_EXPOSURE | FFX_UPSCALE_ENABLE_DYNAMIC_RESOLUTION;
        create.maxRenderSize = {in.outputWidth, in.outputHeight};
        create.maxUpscaleSize = {in.outputWidth, in.outputHeight};
        create.fpMessage = [](uint32_t type, const wchar_t* message) {
            char text[512] = {};
            WideCharToMultiByte(CP_UTF8, 0, message, -1, text, sizeof(text) - 1, nullptr, nullptr);
            if (type == FFX_API_MESSAGE_TYPE_ERROR) log::warn(err::UPSCALE_2, "fsr", "{}", text);
            else log::debug("fsr", "{}", text);
        };
        if (ffxReturnCode_t r = d.createContext(&d.context, &create.header, nullptr); r != FFX_API_RETURN_OK) {
            d.context = nullptr;
            return fail("context creation", r);
        }
        d.outW = in.outputWidth;
        d.outH = in.outputHeight;
        d.lastNs = 0;
    }

    cmd->setTextureState(in.color, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    cmd->setTextureState(in.depth, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    cmd->setTextureState(in.motion, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    cmd->setTextureState(in.output, nvrhi::AllSubresources, nvrhi::ResourceStates::UnorderedAccess);
    cmd->commitBarriers();

    const uint64_t now = nowNs();
    const float deltaMs = d.lastNs ? static_cast<float>(std::clamp<double>(static_cast<double>(now - d.lastNs) / 1.0e6, 0.1, 250.0)) : 16.6f;
    d.lastNs = now;

    ffxDispatchDescUpscale up{};
    up.header.type = FFX_API_DISPATCH_DESC_TYPE_UPSCALE;
    up.commandList = cmd->getNativeObject(nvrhi::ObjectTypes::D3D12_GraphicsCommandList).pointer;
    up.color = ffxApiGetResourceDX12(native(in.color), FFX_API_RESOURCE_STATE_COMPUTE_READ);
    up.depth = ffxApiGetResourceDX12(native(in.depth), FFX_API_RESOURCE_STATE_COMPUTE_READ);
    up.motionVectors = ffxApiGetResourceDX12(native(in.motion), FFX_API_RESOURCE_STATE_COMPUTE_READ);
    up.output = ffxApiGetResourceDX12(native(in.output), FFX_API_RESOURCE_STATE_UNORDERED_ACCESS, FFX_API_RESOURCE_USAGE_UAV);
    up.jitterOffset = {in.jitter[0], in.jitter[1]};
    // Motion vectors are in uv space ([0,1] of the render target): scale them to render pixels.
    up.motionVectorScale = {static_cast<float>(in.renderWidth), static_cast<float>(in.renderHeight)};
    up.renderSize = {in.renderWidth, in.renderHeight};
    up.upscaleSize = {in.outputWidth, in.outputHeight};
    up.enableSharpening = false;
    up.frameTimeDelta = deltaMs;
    up.preExposure = in.preExposure > 0.0f ? in.preExposure : 1.0f;
    up.reset = in.reset;
    // Inverted infinite depth: FSR wants cameraNear = FLT_MAX and cameraFar = the near plane distance.
    up.cameraNear = FLT_MAX;
    up.cameraFar = in.nearZ;
    up.cameraFovAngleVertical = in.fovY;
    up.viewSpaceToMetersFactor = 1.0f;
    up.flags = 0;
    if (ffxReturnCode_t r = d.dispatch(&d.context, &up.header); r != FFX_API_RETURN_OK) return fail("dispatch", r);
    return {};
}

}  // namespace nova::render
