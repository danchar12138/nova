#pragma once

// Flip-model swap chain (PLAN section 12.4): tearing support for vsync-off, back buffers wrapped as NVRHI textures,
// HDR capability detection for the display the window is on.

#include <nvrhi/nvrhi.h>

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/result.h"
#include "nova/rhi/device.h"

struct IDXGISwapChain4;

namespace nova::rhi {

/// What the output (monitor) the window is on reports (IDXGIOutput6::GetDesc1).
struct DisplayInfo {
    bool valid = false;
    bool hdr10 = false;            // the output is in HDR10 (PQ, Rec.2020) mode
    std::string colorSpace;        // DXGI color space name
    uint32_t bitsPerColor = 0;
    float minLuminance = 0, maxLuminance = 0, maxFullFrameLuminance = 0;  // nits
    float red[2]{}, green[2]{}, blue[2]{}, white[2]{};                    // CIE xy primaries
};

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
    /// Number of presents the OS has seen on this swap chain (DXGI frame statistics); with frame generation it counts the generated
    /// frames too. Returns false when the statistics are unavailable.
    bool presentCount(uint32_t* count) const;
    /// Resizes the buffers (waits for the GPU). No-op if the size is unchanged.
    Result<void> resize(uint32_t width, uint32_t height);

    uint32_t width() const { return width_; }
    uint32_t height() const { return height_; }
    nvrhi::Format format() const { return hdr_ ? (pq_ ? nvrhi::Format::R10G10B10A2_UNORM : nvrhi::Format::RGBA16_FLOAT) : nvrhi::Format::RGBA8_UNORM; }
    /// Switches the buffers to scRGB (RGBA16F, linear Rec.709, 1.0 = 80 nits) so HDR content is composed by the OS, or with `pq` to
    /// HDR10 (R10G10B10A2, ST.2084 PQ code values, Rec.2020 primaries, full range). Waits for the GPU.
    Result<void> enableHdr(bool pq = false);
    bool hdr() const { return hdr_; }
    /// True when the buffers are HDR10 (PQ) rather than scRGB; only meaningful when hdr().
    bool pq() const { return pq_; }
    DisplayInfo displayInfo() const;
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
    bool hdr_ = false;
    bool pq_ = false;
};

}  // namespace nova::rhi
