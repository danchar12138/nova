#pragma once

// Flip-model swap chain (PLAN section 12.4): tearing support for vsync-off, back buffers wrapped as NVRHI textures,
// HDR capability detection for the display the window is on.

#include <nvrhi/nvrhi.h>

#include <cstdint>
#include <memory>
#include <vector>

#include "nova/core/result.h"
#include "nova/rhi/device.h"

struct IDXGISwapChain4;

namespace nova::rhi {

struct SwapChainDesc {
    void* hwnd = nullptr;  // HWND
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t bufferCount = 3;
};

class SwapChain {
public:
    static Result<std::unique_ptr<SwapChain>> create(Device& device, const SwapChainDesc& desc);
    ~SwapChain();
    SwapChain(const SwapChain&) = delete;
    SwapChain& operator=(const SwapChain&) = delete;

    /// Back buffer that the next present will show. Valid until present() or resize().
    nvrhi::ITexture* currentBackBuffer() const;
    /// Presents. syncInterval 0 uses tearing when the system supports it. Reports device removal as an error with
    /// NV-GPU-0003, other failures as NV-GPU-0004.
    Result<void> present(bool vsync);
    /// Resizes the buffers (waits for the GPU). No-op if the size is unchanged.
    Result<void> resize(uint32_t width, uint32_t height);

    uint32_t width() const { return width_; }
    uint32_t height() const { return height_; }
    nvrhi::Format format() const { return nvrhi::Format::RGBA8_UNORM; }
    bool tearingSupported() const { return tearing_; }
    /// True if the output the window is on currently displays HDR10 (PQ).
    bool displayIsHdr() const;

    /// Releases the back buffer handles so the device can be audited and shut down.
    void releaseBuffers();

private:
    SwapChain() = default;
    Result<void> wrapBackBuffers();

    Device* device_ = nullptr;
    struct Native;
    std::unique_ptr<Native> native_;
    std::vector<nvrhi::TextureHandle> buffers_;
    uint32_t width_ = 0;
    uint32_t height_ = 0;
    uint32_t bufferCount_ = 3;
    bool tearing_ = false;
};

}  // namespace nova::rhi
