#pragma once

// NVIDIA Streamline (PLAN sections 4.6.9, 4.7 and 12.8): DLSS super resolution / DLAA, DLSS frame generation (2x to 4x), Reflex
// markers and low-latency sleep. The interposer DLL is loaded at run time so that a machine without it (or without an NVIDIA
// GPU) still runs: `create` then reports why Streamline is off and explicit requests fail.
//
// Order of calls:  create (before the D3D12 device)  ->  rhi::Device::create with createFactory()/createDevice()  ->  attach.
// Threads: beginFrame / sleep / marker work from any thread; evaluate and the option setters run on the render thread.

#include <nvrhi/nvrhi.h>

#include <atomic>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <string>

#include "nova/core/result.h"
#include "nova/rhi/device.h"

namespace nova::render {

/// DLSS quality presets (values match sl::DLSSMode without the leading "off").
enum class UpscaleQuality : uint32_t { Off = 0, Performance = 1, Balanced = 2, Quality = 3, UltraPerformance = 4, UltraQuality = 5, Dlaa = 6 };

struct StreamlineDesc {
    std::filesystem::path pluginDir;   // sl.interposer.dll, sl.*.dll and nvngx_*.dll
    std::filesystem::path logDir;      // Streamline's own log files
    bool verbose = false;
};

/// What the GPU, the driver and the OS allow (filled by Streamline::attach).
struct StreamlineFeatures {
    bool loaded = false;
    std::string version;               // "2.14.16"
    bool dlss = false, frameGeneration = false, reflex = false;
    bool dlssRr = false;               // DLSS ray reconstruction (denoiser + upscaler in one)
    std::string dlssReason, frameGenerationReason, reflexReason, dlssRrReason;  // why a feature is unavailable ("" when it works)
    std::string driver;
};

/// Per-frame inputs of Streamline: camera constants for the upscaler / frame generation and the tagged resources. Matrices are
/// 16 floats in the Three.js (column-major) layout, which is the row-vector layout Streamline expects.
struct FrameInputs {
    uint64_t frame = 0;
    nvrhi::ITexture* color = nullptr;    // scene color at render resolution (scaling input)
    nvrhi::ITexture* depth = nullptr;    // reverse-Z depth at render resolution
    nvrhi::ITexture* motion = nullptr;   // uv-space motion vectors at render resolution
    nvrhi::ITexture* output = nullptr;   // upscaled image at display resolution (needs unordered access)
    nvrhi::ITexture* hudless = nullptr;  // final image without the user interface (frame generation)
    nvrhi::ITexture* ui = nullptr;       // user interface color + alpha (frame generation)
    bool userInterface = false;          // the application composes a UI layer: hudless and ui are valid for the whole frame
    uint32_t renderWidth = 0, renderHeight = 0, outputWidth = 0, outputHeight = 0;
    float jitter[2] = {0, 0};            // render pixels
    float preExposure = 1.0f;
    bool reset = false;
    bool denoise = false;                // run DLSS ray reconstruction instead of super resolution: `color` is noisy, the guides below are required
    nvrhi::ITexture* diffuseAlbedo = nullptr;    // guides of ray reconstruction at render resolution
    nvrhi::ITexture* specularAlbedo = nullptr;
    nvrhi::ITexture* normals = nullptr;          // world space normal in xyz, perceptual roughness in w
    float worldToView[16] = {}, viewToWorld[16] = {};
    bool upscale = false;                // run DLSS (otherwise only the constants and tags for frame generation are set)
    float nearZ = 0.1f, farZ = 1000.0f, fovY = 1.0f, aspect = 1.0f;
    float cameraPos[3] = {0, 0, 0}, cameraUp[3] = {0, 1, 0}, cameraRight[3] = {1, 0, 0}, cameraFwd[3] = {0, 0, -1};
    float viewToClip[16] = {}, clipToView[16] = {}, clipToPrevClip[16] = {}, prevClipToClip[16] = {};
};

/// Frame generation state reported by Streamline after the last present.
struct FrameGenerationState {
    bool valid = false;
    uint32_t status = 0;               // sl::DLSSGStatus bits, 0 = ok
    uint32_t framesPresented = 0;      // frames shown for the last rendered frame (1 = frame generation not active)
    uint32_t maxFrames = 0;
};

/// Latency reported by Reflex for a recent frame (milliseconds).
struct LatencyReport {
    bool valid = false;
    double simToGpuEndMs = 0;          // simulation start -> GPU finished rendering (the latency the game controls)
    double renderSubmitMs = 0;
    double gpuFrameMs = 0;
};

class Streamline {
public:
    /// Loads the interposer and initialises Streamline. Fails (with the reason) when the DLL is missing or the init call fails.
    static Result<std::unique_ptr<Streamline>> create(const StreamlineDesc& desc);
    ~Streamline();
    Streamline(const Streamline&) = delete;
    Streamline& operator=(const Streamline&) = delete;

    /// Entry points to pass to rhi::DeviceDesc so that the device and the swap chain go through the interposer.
    rhi::CreateFactoryFn createFactory() const;
    rhi::CreateDeviceFn createDevice() const;

    /// Gives Streamline the device: must be the first call on the device (rhi::DeviceDesc::onDeviceCreated). False when it fails.
    bool setDevice(ID3D12Device* device);
    /// Call once after the device exists: queries which features work on this adapter.
    Result<void> attach(rhi::Device& device);
    const StreamlineFeatures& features() const;

    // ---- configuration (any thread; applied on the next frame) ---------------------------------------------------------
    void setUpscale(UpscaleQuality quality);
    UpscaleQuality upscale() const;
    /// Frames shown per rendered frame: 1 = off, 2 = 2x, 3 = 3x, 4 = 4x.
    Result<void> setFrameGeneration(uint32_t framesShown);
    /// Maximum extra frames per rendered frame (0 until reported on the present thread).
    uint32_t maxGeneratedFrames() const;
    /// Recheck a request against a newly reported limit. Zero means not yet known, not unsupported.
    static constexpr bool validFrameCount(uint32_t shown, uint32_t maxExtra) {
        return shown >= 1 && shown <= 4 && (maxExtra == 0 || shown - 1 <= maxExtra);
    }
    /// First failed Reflex option application makes the run invalid.
    bool reflexFailed() const;
    uint32_t frameGeneration() const;
    void setReflex(bool on);
    bool reflex() const;
    /// Render size DLSS wants for an output size and quality; false when DLSS is unavailable.
    bool optimalRenderSize(UpscaleQuality quality, uint32_t outputWidth, uint32_t outputHeight, uint32_t* width, uint32_t* height);

    // ---- Reflex (any thread) ---------------------------------------------------------------------------------------------
    enum class Marker : uint32_t { SimulationStart = 0, SimulationEnd = 1, RenderSubmitStart = 2, RenderSubmitEnd = 3, PresentStart = 4, PresentEnd = 5 };
    /// Blocks the calling thread so the next frame starts as late as it can without losing throughput (game thread, once per frame).
    void sleep(uint64_t frame);
    void marker(Marker marker, uint64_t frame);

    // ---- render thread -------------------------------------------------------------------------------------------------------
    /// Applies the option changes, sets the constants and tags, and (when `inputs.upscale`) records the DLSS evaluation into `cmd`.
    /// The caller must invalidate the command list state afterwards (Streamline records raw D3D12 commands).
    Result<void> record(nvrhi::ICommandList* cmd, const FrameInputs& inputs);
    FrameGenerationState frameGenerationState();
    /// Present thread only: switch off previously applied generation even when TAA no longer records native passes.
    void preparePresent();
    /// Present thread only: failed option application or driver status, if any.
    const Error& presentationError() const;
    LatencyReport latency();

    /// First step of the exit sequence (PLAN appendix A.2): turns frame generation off. The caller then presents a few more frames
    /// and finally destroys this object.
    void beginShutdown();

private:
    Streamline();
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

/// Name of a Streamline result code ("eErrorFeatureNotSupported", ...), for logs.
const char* streamlineResultName(int result);

}  // namespace nova::render
