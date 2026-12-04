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

Result<void> SwapChain::resize(uint32_t width, uint32_t height) {
    if (width == 0 || height == 0 || (width == width_ && height == height_)) {
        return {};
    }
    device_->waitIdle();
    buffers_.clear();
    device_->nvrhi()->runGarbageCollection();
    HRESULT result = native_->swapChain->ResizeBuffers(bufferCount_, width, height, DXGI_FORMAT_R8G8B8A8_UNORM,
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

void SwapChain::releaseBuffers() {
    if (device_ && !buffers_.empty()) {
        device_->waitIdle();
        buffers_.clear();
        device_->nvrhi()->runGarbageCollection();
    }
}

}  // namespace nova::rhi
