#pragma once

// Upscaler, frame generation and low-latency configuration of a run (PLAN sections 4.7 and 12.8): decides which of DLSS, FSR 3.1
// or the engine's own TAA runs, owns the Streamline instance and exposes them to scripts through gpu services and native handlers.

#include <atomic>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

#include "nova/app/options.h"
#include "nova/gpu/gpu.h"
#include "nova/platform/adapter.h"
#include "nova/render/fsr.h"
#include "nova/render/nrd.h"
#include "nova/render/streamline.h"
#include "nova/rhi/device.h"

namespace nova::app {

/// Layout of the `values` array of the "streamline.frame" native command (kept in sync with lib/nova/render/upscale.ts).
namespace frame_values {
enum : size_t {
    Flags = 0,              // bit 0: run the upscaler, bit 1: reset temporal history, bit 2: a UI layer is composed (Hudless and Ui textures valid), bit 3: ray reconstruction (guides valid)
    RenderWidth = 1, RenderHeight = 2, OutputWidth = 3, OutputHeight = 4,
    JitterX = 5, JitterY = 6, PreExposure = 7,
    Near = 8, Far = 9, FovY = 10, Aspect = 11,
    CameraPos = 12, CameraUp = 15, CameraRight = 18, CameraFwd = 21,
    ViewToClip = 24, ClipToView = 40, ClipToPrevClip = 56, PrevClipToClip = 72,
    WorldToView = 88, ViewToWorld = 104,   // ray reconstruction only
    Count = 120,
};
}  // namespace frame_values
/// Texture slots of the same command.
namespace frame_textures { enum : size_t { Color = 0, Depth = 1, Motion = 2, Output = 3, Hudless = 4, Ui = 5, DiffuseAlbedo = 6, SpecularAlbedo = 7, Normals = 8, Count = 9 }; }

/// `nova streamline [adapter=...]`: creates a headless device through Streamline and prints which features the GPU supports as JSON
/// (used by `nova doctor`).
int runStreamlineProbe(const std::vector<std::string>& args);

class Upscaling {
public:
    /// Before the D3D12 device exists: loads Streamline when the options need it (an NVIDIA adapter and dlss, frame
    /// generation or Reflex). Defers capability checks to attach().
    static std::unique_ptr<Upscaling> create(const RunOptions& options, const platform::AdapterInfo& adapter, const std::filesystem::path& pluginDir);
    ~Upscaling();

    void configureDevice(rhi::DeviceDesc& desc) const;
    /// After the device exists: queries the features and resolves the effective upscaler, frame generation and Reflex settings.
    Result<void> attach(rhi::Device& device);
    /// Render thread: check capabilities only known after present, including on the last frame.
    void checkPresentedFrame();
    /// Read from either thread. The first error is immutable after publication.
    const Error* failure() const { return failed_.load() ? &firstError_ : nullptr; }
    /// Registers the "streamline.frame" and "fsr.frame" native commands and the "upscaler" service.
    void registerWith(gpu::Gpu& gpu);

    render::Streamline* streamline() const { return streamline_.get(); }
    /// "dlss", "fsr", "taa" or "off".
    const std::string& effective() const { return effective_; }
    /// JSON object for the scripts (native.config.render): upscaler, quality, frameGeneration, reflex.
    std::string configJson() const;
    /// JSON for reports and the run summary: configJson plus what was requested and which features the GPU has.
    std::string reportJson() const;

private:
    Upscaling() = default;
    std::string serviceReply(const std::string& request);

    RunOptions options_;
    platform::AdapterInfo adapter_;
    std::filesystem::path pluginDir_;
    std::unique_ptr<render::Streamline> streamline_;
    std::unique_ptr<render::Fsr> fsr_;
    std::unique_ptr<render::Nrd> nrd_;   // created at the first "nrd.denoise" call
    std::string effective_ = "taa";
    std::string quality_ = "quality";
    uint32_t frameGeneration_ = 1;
    bool reflex_ = false;
    std::string streamlineError_;
    void fail(const Error& error);   // single writer: render thread
    Error firstError_;
    std::atomic<bool> failed_{false};
};

}  // namespace nova::app
