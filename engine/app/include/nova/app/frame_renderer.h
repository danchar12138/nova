#pragma once

// Render-thread submission and screenshot readback.

#include <nvrhi/nvrhi.h>

#include <array>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/image_io.h"
#include "nova/core/result.h"
#include "nova/gpu/gpu.h"
#include "nova/render/streamline.h"
#include "nova/rhi/device.h"
#include "nova/rhi/swapchain.h"

namespace nova::app {

struct FramePacket {
    uint64_t frame = 0;                       // 1-based
    uint32_t width = 0;                       // requested target size (window client size or headless res)
    uint32_t height = 0;
    bool hold = false;                        // paused: show the previous picture again without clearing or running commands
    bool screenshot = false;
    // CLI shots= only. Simulation time can diverge from the render loop while held.
    uint64_t requestedCaptureFrame = 0, capturedSimFrame = 0;
    uint64_t shotTag = 0;                     // identifies the screenshot callback
    std::filesystem::path screenshotBase;     // path without extension; .png (and .exr when hdr, .pq.png for hdr=pq) are appended
    std::shared_ptr<gpu::FrameCommands> commands;  // GPU commands the scripts recorded for this frame (may be null)
};

struct FrameStats {
    uint32_t targetWidth = 0, targetHeight = 0;
    gpu::Gpu::FrameActivity activity{};
    double cpuMs = 0.0;                       // render-thread time to record and submit the frame
    uint64_t gpuFrame = 0;                    // packet measured by gpuMs
    double gpuMs = -1.0;                      // GPU time of an earlier frame (timer queries lag), -1 if not ready
    uint32_t presentCount = 0;                // DXGI present statistics after this frame (0 = unavailable)
    uint32_t framesShown = 1;                 // frames the display shows for this rendered frame (frame generation: 2..4)
};

class FrameRenderer {
public:
    struct Desc {
        std::array<float, 4> clearColor = {0, 0, 0, 1};
        bool hdr = false;                     // also keep an HDR target: RGBA16F (scRGB) with EXR screenshots, or with hdrPq an R10G10B10A2 one (HDR10) with 16-bit PNG screenshots
        bool hdrPq = false;                   // the HDR target holds ST.2084 PQ code values of Rec.2020 (hdr=pq); must match the swap chain
        bool vsync = false;
        gpu::Gpu* gpu = nullptr;              // executes the scripts' commands each frame; owned by the caller
        render::Streamline* streamline = nullptr;  // Reflex markers and frame generation state; owned by the caller
    };

    /// `swapChain` may be null (headless).
    static Result<std::unique_ptr<FrameRenderer>> create(rhi::Device& device, rhi::SwapChain* swapChain, uint32_t width,
                                                          uint32_t height, const Desc& desc);
    ~FrameRenderer();

    // Offline SDR only. Finish the previous ticket after the next submit and flush the tail at shutdown.
    struct Readback {
        nvrhi::StagingTextureHandle staging;
        uint64_t fence = 0;
    };
    Result<void> finish(Readback& ticket, Image& image, uint64_t& fenceNs, uint64_t& copyNs);
    Result<void> render(const FramePacket& packet, FrameStats* stats, std::vector<std::filesystem::path>* shots,
                        Readback* deferred = nullptr);

    /// After the last submission, collect outstanding frame timestamps once.
    std::vector<FrameStats> finishTimers();

    /// Releases GPU resources before the device is audited.
    void release();

private:
    FrameRenderer() = default;
    void readTimer(int slot, FrameStats& stats);
    Result<void> createTargets(uint32_t width, uint32_t height);
    Result<void> readback(bool half, const std::filesystem::path& base, std::vector<std::filesystem::path>* shots,
                          nvrhi::IStagingTexture* staging, Image* deferredPng = nullptr);

    rhi::Device* device_ = nullptr;
    rhi::SwapChain* swapChain_ = nullptr;
    Desc desc_;
    uint32_t width_ = 0;
    uint32_t height_ = 0;
    nvrhi::TextureHandle color_;       // RGBA8 display target (screenshots, copied to the swap chain)
    nvrhi::TextureHandle hdrColor_;    // RGBA16F scene target when hdr
    nvrhi::StagingTextureHandle staging_;
    nvrhi::StagingTextureHandle stagingHdr_;
    nvrhi::CommandListHandle commandList_;
    static constexpr int kFramesInFlight = 2;
    uint64_t frameFence_[kFramesInFlight] = {0, 0};
    nvrhi::TimerQueryHandle timers_[rhi::kTimerSlots];
    uint64_t timerFrame_[rhi::kTimerSlots]{};
};

}  // namespace nova::app
