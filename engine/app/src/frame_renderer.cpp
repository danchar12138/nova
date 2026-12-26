#include "nova/app/frame_renderer.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <format>

#include "nova/core/clock.h"
#include "nova/core/image_io.h"
#include "nova/core/log.h"
#include "nova/core/profile.h"

namespace nova::app {
namespace {

nvrhi::TextureDesc colorDesc(uint32_t w, uint32_t h, nvrhi::Format format, const char* name) {
    return nvrhi::TextureDesc()
        .setWidth(w)
        .setHeight(h)
        .setFormat(format)
        .setIsRenderTarget(true)
        .setInitialState(nvrhi::ResourceStates::RenderTarget)
        .setKeepInitialState(true)
        .setDebugName(name);
}

}  // namespace

Result<std::unique_ptr<FrameRenderer>> FrameRenderer::create(rhi::Device& device, rhi::SwapChain* swapChain,
                                                              uint32_t width, uint32_t height, const Desc& desc) {
    std::unique_ptr<FrameRenderer> self(new FrameRenderer());
    self->device_ = &device;
    self->swapChain_ = swapChain;
    self->desc_ = desc;
    if (auto r = self->createTargets(width, height); !r) {
        return r.error();
    }
    self->commandList_ = device.nvrhi()->createCommandList();
    for (auto& timer : self->timers_) {
        timer = device.nvrhi()->createTimerQuery();
        if (!timer) return makeError(err::GPU_7, "cannot allocate the frame timer queries");
    }
    return self;
}

FrameRenderer::~FrameRenderer() {
    release();
}

void FrameRenderer::release() {
    if (!device_) {
        return;
    }
    device_->waitIdle();
    commandList_ = nullptr;
    for (auto& timer : timers_) timer = nullptr;
    color_ = nullptr;
    hdrColor_ = nullptr;
    staging_ = nullptr;
    stagingHdr_ = nullptr;
    device_->nvrhi()->runGarbageCollection();
}

Result<void> FrameRenderer::createTargets(uint32_t width, uint32_t height) {
    if (width == 0 || height == 0) {
        return makeError(err::GPU_5, "render target size must be non-zero");
    }
    nvrhi::IDevice* nv = device_->nvrhi();
    width_ = width;
    height_ = height;
    color_ = nv->createTexture(colorDesc(width, height, nvrhi::Format::RGBA8_UNORM, "scene color"));
    if (desc_.hdr) {
        const nvrhi::Format hdrFormat = desc_.hdrPq ? nvrhi::Format::R10G10B10A2_UNORM : nvrhi::Format::RGBA16_FLOAT;
        hdrColor_ = nv->createTexture(colorDesc(width, height, hdrFormat, "scene color hdr"));
    }
    if (!color_ || (desc_.hdr && !hdrColor_)) {
        return makeError(err::GPU_5, std::format("cannot create {}x{} render targets", width, height));
    }
    return {};
}

void FrameRenderer::readTimer(int slot, FrameStats& stats) {
    auto* nv = device_->nvrhi();
    if (!timerFrame_[slot] || !nv->pollTimerQuery(timers_[slot]))
        return;
    stats.gpuFrame = timerFrame_[slot];
    stats.gpuMs = static_cast<double>(nv->getTimerQueryTime(timers_[slot])) * 1000.0;
    if (desc_.gpu)
        desc_.gpu->recordFrameTime(stats.gpuFrame, stats.gpuMs);
    timerFrame_[slot] = 0;
}

std::vector<FrameStats> FrameRenderer::finishTimers() {
    for (const auto fence : frameFence_) device_->waitForFence(fence);
    std::vector<FrameStats> tail;
    for (int i = 0; i < static_cast<int>(rhi::kTimerSlots); ++i) {
        FrameStats sample;
        readTimer(i, sample);
        if (sample.gpuFrame)
            tail.push_back(std::move(sample));
    }
    return tail;
}

Result<void> FrameRenderer::render(const FramePacket& packet, FrameStats* stats,
                                   std::vector<std::filesystem::path>* shots, Readback* deferred) {
    NOVA_ZONE("FrameRenderer::render");
    uint64_t cpuStart = nowNs();
    nvrhi::IDevice* nv = device_->nvrhi();

    if (deferred && (!packet.screenshot || desc_.hdr || swapChain_ || deferred->staging))
        return makeError(err::GPU_5, "deferred readback requires a fresh ticket and a headless SDR shot");
    // Never record frame N until frame N - kFramesInFlight has finished on the GPU.
    int slot = static_cast<int>(packet.frame % kFramesInFlight);
    device_->waitForFence(frameFence_[slot]);
    if (desc_.gpu && packet.frame > kFramesInFlight) desc_.gpu->frameCompleted(packet.frame - kFramesInFlight);

    // Resize both the swap chain and the targets together; the copy below needs identical sizes.
    if (swapChain_ && packet.width != 0 && packet.height != 0 && (packet.width != width_ || packet.height != height_)) {
        if (auto r = swapChain_->resize(packet.width, packet.height); !r) return r;
        device_->waitIdle();
        color_ = nullptr;
        hdrColor_ = nullptr;
        staging_ = nullptr;
        stagingHdr_ = nullptr;
        nv->runGarbageCollection();
        if (auto r = createTargets(swapChain_->width(), swapChain_->height()); !r) return r;
    }

    if (packet.screenshot) {
        if (!staging_)
            staging_ = nv->createStagingTexture(color_->getDesc(), nvrhi::CpuAccessMode::Read);
        if (desc_.hdr && !stagingHdr_)
            stagingHdr_ = nv->createStagingTexture(hdrColor_->getDesc(), nvrhi::CpuAccessMode::Read);
        if (!staging_ || (desc_.hdr && !stagingHdr_))
            return makeError(err::GPU_5, "cannot allocate screenshot staging");
    }

    if (stats) {
        stats->targetWidth = width_;
        stats->targetHeight = height_;
    }

    // GPU time of the frame that last used this timer slot (it finished at least two frames ago).
    const bool hold = packet.hold;
    int timerSlot = static_cast<int>(packet.frame % rhi::kTimerSlots);
    if (!hold) {
        if (stats)
            readTimer(timerSlot, *stats);
        nv->resetTimerQuery(timers_[timerSlot]);
    }

    render::Streamline* sl = desc_.streamline;
    if (sl) sl->marker(render::Streamline::Marker::RenderSubmitStart, packet.frame);
    nvrhi::ICommandList* cmd = commandList_.Get();
    cmd->open();
    if (!hold) {
        cmd->beginTimerQuery(timers_[timerSlot]);
        if (desc_.gpu) {
            desc_.gpu->beginFramePasses(packet.frame);
            desc_.gpu->passBegin(cmd, "engine: clear");
        }
        const nvrhi::Color clear(desc_.clearColor[0], desc_.clearColor[1], desc_.clearColor[2], desc_.clearColor[3]);
        cmd->clearTextureFloat(color_, nvrhi::AllSubresources, clear);
        if (desc_.hdr) {
            cmd->clearTextureFloat(hdrColor_, nvrhi::AllSubresources, clear);
        }
        if (desc_.gpu && packet.commands) {
            desc_.gpu->execute(*packet.commands, cmd, color_, hdrColor_, stats ? &stats->activity : nullptr);
        }
    }
    if (!hold && desc_.gpu) desc_.gpu->passBegin(cmd, "engine: copy to swap chain");
    if (swapChain_) {
        // An scRGB swap chain shows the HDR target; the 8-bit target is for PNG screenshots.
        cmd->copyTexture(swapChain_->currentBackBuffer(), nvrhi::TextureSlice(), swapChain_->hdr() ? hdrColor_ : color_, nvrhi::TextureSlice());
    }
    if (packet.screenshot) {
        cmd->copyTexture(staging_, nvrhi::TextureSlice(), color_, nvrhi::TextureSlice());
        if (desc_.hdr) {
            cmd->copyTexture(stagingHdr_, nvrhi::TextureSlice(), hdrColor_, nvrhi::TextureSlice());
        }
    }
    if (!hold && desc_.gpu) desc_.gpu->passEnd(cmd);
    if (!hold) cmd->endTimerQuery(timers_[timerSlot]);
    cmd->close();
    nv->executeCommandList(cmd);
    if (!hold) timerFrame_[timerSlot] = packet.frame;
    if (sl) sl->marker(render::Streamline::Marker::RenderSubmitEnd, packet.frame);

    if (swapChain_) {
        NOVA_ZONE("present");
        if (sl) {
            sl->preparePresent();
            sl->marker(render::Streamline::Marker::PresentStart, packet.frame);
        }
        if (auto r = swapChain_->present(desc_.vsync); !r) {
            return r;
        }
        if (sl) {
            sl->marker(render::Streamline::Marker::PresentEnd, packet.frame);
            if (sl->features().frameGeneration && (sl->frameGeneration() > 1 || packet.frame <= 3)) {
                const render::FrameGenerationState state = sl->frameGenerationState();
                if (stats && state.valid && state.framesPresented > 0) stats->framesShown = state.framesPresented;
            }
        }
    }
    if (swapChain_ && stats && !hold) {
        uint32_t count = 0;
        if (swapChain_->presentCount(&count)) stats->presentCount = count;
    }
    frameFence_[slot] = device_->signalFence();
    nv->runGarbageCollection();

    if (packet.screenshot) {
        if (deferred) {
            deferred->fence = frameFence_[slot];
            deferred->staging = std::move(staging_);
        } else {
            device_->waitForFence(frameFence_[slot]);
            if (auto r = readback(false, packet.screenshotBase, shots, staging_); !r)
                return r;
            if (desc_.hdr) {
                if (auto r = readback(true, packet.screenshotBase, shots, stagingHdr_); !r)
                    return r;
            }
        }
    }
    if (stats) {
        stats->cpuMs = static_cast<double>(nowNs() - cpuStart) / 1.0e6;
    }
    return {};
}

Result<void> FrameRenderer::finish(Readback& ticket, Image& image, uint64_t& fenceNs, uint64_t& copyNs) {
    if (!ticket.staging)
        return makeError(err::GPU_5, "missing deferred screenshot");
    const auto start = nowNs();
    device_->waitForFence(ticket.fence);
    const auto ready = nowNs();
    auto result = readback(false, {}, nullptr, ticket.staging, &image);
    fenceNs = ready - start;
    copyNs = nowNs() - ready;
    if (!staging_)
        staging_ = std::move(ticket.staging);
    else
        ticket.staging = nullptr;
    return result;
}

Result<void> FrameRenderer::readback(bool half, const std::filesystem::path& base,
                                     std::vector<std::filesystem::path>* shots, nvrhi::IStagingTexture* staging,
                                     Image* deferredPng) {
    size_t pitch = 0;
    void* mapped = device_->nvrhi()->mapStagingTexture(staging, nvrhi::TextureSlice().resolve(staging->getDesc()),
                                                        nvrhi::CpuAccessMode::Read, &pitch);
    if (!mapped) {
        return makeError(err::GPU_5, "mapStagingTexture failed");
    }
    Result<void> result;
    std::filesystem::path path = base;
    if (half && desc_.hdrPq) {
        path += ".pq.png";
        result = writePngHdr10(path, width_, height_, static_cast<const uint32_t*>(mapped), static_cast<uint32_t>(pitch));
    } else if (half) {
        path += ".exr";
        result = writeExrHalf(path, width_, height_, static_cast<const uint16_t*>(mapped), static_cast<uint32_t>(pitch));
    } else if (deferredPng) {
        const size_t row = width_ * 4ull;
        deferredPng->width = width_;
        deferredPng->height = height_;
        deferredPng->rgba.resize(row * height_);
        for (size_t y = 0; y < height_; ++y)
            std::memcpy(deferredPng->rgba.data() + y * row, static_cast<const uint8_t*>(mapped) + y * pitch, row);
        device_->nvrhi()->unmapStagingTexture(staging);
        return {};
    } else {
        path += ".png";
        result = writePng(path, width_, height_, static_cast<const uint8_t*>(mapped), static_cast<uint32_t>(pitch));
    }
    device_->nvrhi()->unmapStagingTexture(staging);
    if (!result) {
        return makeError(err::IO_1, "cannot write " + path.string() + ": " + result.error().message);
    }
    std::error_code ec;
    if (shots) shots->push_back(std::filesystem::absolute(path, ec));
    log::info("gpu", "screenshot written: {}", std::filesystem::absolute(path, ec).string());
    return {};
}

}  // namespace nova::app
