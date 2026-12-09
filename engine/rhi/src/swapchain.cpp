#include "nova/rhi/swapchain.h"

#include <d3d12.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include <format>

#include "nova/core/log.h"

using Microsoft::WRL::ComPtr;

namespace nova::rhi {

struct SwapChain::Native {
    ComPtr<IDXGISwapChain4> swapChain;
    HWND hwnd = nullptr;
};

namespace {
std::string hr(HRESULT value) {
    return std::format("0x{:08x}", static_cast<uint32_t>(value));
}
}  // namespace

Result<std::unique_ptr<SwapChain>> SwapChain::create(Device& device, const SwapChainDesc& desc) {
    std::unique_ptr<SwapChain> self(new SwapChain());
    self->device_ = &device;
    self->native_ = std::make_unique<Native>();
    self->native_->hwnd = static_cast<HWND>(desc.hwnd);
    self->width_ = desc.width;
    self->height_ = desc.height;
    self->bufferCount_ = desc.bufferCount;

    BOOL allowTearing = FALSE;
    ComPtr<IDXGIFactory5> factory5;
    if (SUCCEEDED(device.factory()->QueryInterface(IID_PPV_ARGS(&factory5)))) {
        factory5->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING, &allowTearing, sizeof(allowTearing));
    }
    self->tearing_ = allowTearing == TRUE;

    DXGI_SWAP_CHAIN_DESC1 sd{};
    sd.Width = desc.width;
    sd.Height = desc.height;
    sd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    sd.SampleDesc.Count = 1;
    sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    sd.BufferCount = desc.bufferCount;
    sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
    sd.Scaling = DXGI_SCALING_STRETCH;
    sd.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
    sd.Flags = self->tearing_ ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0;

    ComPtr<IDXGISwapChain1> sc1;
    HRESULT result = device.factory()->CreateSwapChainForHwnd(device.graphicsQueue(), self->native_->hwnd, &sd, nullptr,
                                                              nullptr, &sc1);
    if (FAILED(result)) {
        return makeError(err::GPU_4, "CreateSwapChainForHwnd failed: " + hr(result));
    }
    device.factory()->MakeWindowAssociation(self->native_->hwnd, DXGI_MWA_NO_ALT_ENTER);
    result = sc1.As(&self->native_->swapChain);
    if (FAILED(result)) {
        return makeError(err::GPU_4, "IDXGISwapChain4 is not available: " + hr(result));
    }
    if (auto wrapped = self->wrapBackBuffers(); !wrapped) {
        return wrapped.error();
    }
    log::info("gpu", "swap chain {}x{} ({} buffers, flip model, tearing {})", desc.width, desc.height, desc.bufferCount,
              self->tearing_ ? "supported" : "unsupported");
    return self;
}

SwapChain::~SwapChain() {
    releaseBuffers();
}

Result<void> SwapChain::wrapBackBuffers() {
    buffers_.clear();
    for (uint32_t i = 0; i < bufferCount_; ++i) {
        ComPtr<ID3D12Resource> resource;
        HRESULT result = native_->swapChain->GetBuffer(i, IID_PPV_ARGS(&resource));
        if (FAILED(result)) {
            return makeError(err::GPU_4, "GetBuffer failed: " + hr(result));
        }
        auto desc = nvrhi::TextureDesc()
                        .setWidth(width_)
                        .setHeight(height_)
                        .setFormat(format())
                        .setIsRenderTarget(true)
                        .setInitialState(nvrhi::ResourceStates::Present)
                        .setKeepInitialState(true)
                        .setDebugName("backbuffer");
        buffers_.push_back(device_->nvrhi()->createHandleForNativeTexture(nvrhi::ObjectTypes::D3D12_Resource,
                                                                          nvrhi::Object(resource.Get()), desc));
    }
    return {};
}

nvrhi::ITexture* SwapChain::currentBackBuffer() const {
    return buffers_[native_->swapChain->GetCurrentBackBufferIndex()].Get();
}

Result<void> SwapChain::present(bool vsync) {
    UINT flags = (!vsync && tearing_) ? DXGI_PRESENT_ALLOW_TEARING : 0;
    HRESULT result = native_->swapChain->Present(vsync ? 1 : 0, flags);
    if (result == DXGI_ERROR_DEVICE_REMOVED || result == DXGI_ERROR_DEVICE_RESET) {
        return makeError(err::GPU_3, "Present reported " + hr(result));
    }
    if (FAILED(result)) {
        return makeError(err::GPU_4, "Present failed: " + hr(result));
    }
    return {};
}

bool SwapChain::presentCount(uint32_t* count) const {
    DXGI_FRAME_STATISTICS stats{};
    if (FAILED(native_->swapChain->GetFrameStatistics(&stats))) return false;
    *count = stats.PresentCount;
    return true;
}

Result<void> SwapChain::resize(uint32_t width, uint32_t height) {
    if (width == 0 || height == 0 || (width == width_ && height == height_)) {
        return {};
    }
    device_->waitIdle();
    buffers_.clear();
    device_->nvrhi()->runGarbageCollection();
    HRESULT result = native_->swapChain->ResizeBuffers(bufferCount_, width, height, hdr_ ? (pq_ ? DXGI_FORMAT_R10G10B10A2_UNORM : DXGI_FORMAT_R16G16B16A16_FLOAT) : DXGI_FORMAT_R8G8B8A8_UNORM,
                                                       tearing_ ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0);
    if (FAILED(result)) {
        return makeError(err::GPU_4, "ResizeBuffers failed: " + hr(result));
    }
    width_ = width;
    height_ = height;
    return wrapBackBuffers();
}

bool SwapChain::displayIsHdr() const {
    ComPtr<IDXGIOutput> output;
    if (FAILED(native_->swapChain->GetContainingOutput(&output))) {
        return false;
    }
    ComPtr<IDXGIOutput6> output6;
    DXGI_OUTPUT_DESC1 desc{};
    return SUCCEEDED(output.As(&output6)) && SUCCEEDED(output6->GetDesc1(&desc)) &&
           desc.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
}

Result<void> SwapChain::enableHdr(bool pq) {
    if (hdr_ && pq_ == pq) return {};
    device_->waitIdle();
    buffers_.clear();
    device_->nvrhi()->runGarbageCollection();
    const DXGI_FORMAT format = pq ? DXGI_FORMAT_R10G10B10A2_UNORM : DXGI_FORMAT_R16G16B16A16_FLOAT;
    const char* what = pq ? "HDR10 (R10G10B10A2)" : "scRGB (RGBA16F)";
    HRESULT result = native_->swapChain->ResizeBuffers(bufferCount_, width_, height_, format, tearing_ ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0);
    if (FAILED(result)) {
        wrapBackBuffers();
        return makeError(err::GPU_4, std::string("ResizeBuffers to ") + what + " failed: " + hr(result));
    }
    result = native_->swapChain->SetColorSpace1(pq ? DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020 : DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709);
    if (FAILED(result)) {
        // Leave the chain in a usable SDR state.
        native_->swapChain->ResizeBuffers(bufferCount_, width_, height_, DXGI_FORMAT_R8G8B8A8_UNORM, tearing_ ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0);
        wrapBackBuffers();
        return makeError(err::GPU_4, std::string("SetColorSpace1 for ") + what + " failed: " + hr(result));
    }
    hdr_ = true;
    pq_ = pq;
    log::info("gpu", "swap chain switched to {}", pq ? "HDR10 (R10G10B10A2, ST.2084 PQ, Rec.2020)" : "scRGB (RGBA16F, linear Rec.709, 1.0 = 80 nits)");
    return wrapBackBuffers();
}

DisplayInfo SwapChain::displayInfo() const {
    DisplayInfo info;
    ComPtr<IDXGIOutput> output;
    if (FAILED(native_->swapChain->GetContainingOutput(&output))) return info;
    ComPtr<IDXGIOutput6> output6;
    DXGI_OUTPUT_DESC1 desc{};
    if (FAILED(output.As(&output6)) || FAILED(output6->GetDesc1(&desc))) return info;
    info.valid = true;
    info.hdr10 = desc.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
    switch (desc.ColorSpace) {
        case DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709: info.colorSpace = "sRGB (G2.2, Rec.709, full range)"; break;
        case DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709: info.colorSpace = "scRGB (linear, Rec.709)"; break;
        case DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020: info.colorSpace = "HDR10 (PQ, Rec.2020, full range)"; break;
        default: info.colorSpace = std::format("DXGI color space {}", static_cast<int>(desc.ColorSpace)); break;
    }
    info.bitsPerColor = desc.BitsPerColor;
    info.minLuminance = desc.MinLuminance;
    info.maxLuminance = desc.MaxLuminance;
    info.maxFullFrameLuminance = desc.MaxFullFrameLuminance;
    for (int i = 0; i < 2; ++i) {
        info.red[i] = desc.RedPrimary[i]; info.green[i] = desc.GreenPrimary[i]; info.blue[i] = desc.BluePrimary[i]; info.white[i] = desc.WhitePoint[i];
    }
    return info;
}

void SwapChain::releaseBuffers() {
    if (device_ && !buffers_.empty()) {
        device_->waitIdle();
        buffers_.clear();
        device_->nvrhi()->runGarbageCollection();
    }
}

}  // namespace nova::rhi
