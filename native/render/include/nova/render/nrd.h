#pragma once

// NVIDIA Real-Time Denoisers: SIGMA for sun visibility, REBLUR for the diffuse and specular signals of the hybrid
// renderer. NRD hands out compute dispatches (DXIL pipelines, resource lists, constants); this wrapper turns them into
// NVRHI pipelines and records them (no NRI). Runs on the render thread. The signals are demodulated by the caller
// (radiance / albedo), the hit distance is normalised with the NRD parameters (see nova/hybrid.slang).

#include <nvrhi/nvrhi.h>

#include <memory>

#include "nova/core/result.h"
#include "nova/rhi/device.h"

namespace nova::render {

struct NrdFrame {
    nvrhi::ITexture* motion = nullptr;           // rg16f, uv units: previous = current + motion (not jittered)
    nvrhi::ITexture* normalRoughness = nullptr;  // rgba16f: xyz world normal, w perceptual roughness
    nvrhi::ITexture* viewZ = nullptr;            // r32f: view space z (negative in front of the camera), 1e30 for the sky
    nvrhi::ITexture* diffuseIn = nullptr;        // rgba16f: demodulated diffuse radiance, w normalised hit distance
    nvrhi::ITexture* specularIn = nullptr;       // rgba16f: demodulated specular radiance, w normalised hit distance
    nvrhi::ITexture* diffuseOut = nullptr;       // same layout as the inputs
    nvrhi::ITexture* specularOut = nullptr;
    nvrhi::ITexture* confidence = nullptr;
    nvrhi::ITexture* penumbra = nullptr;
    nvrhi::ITexture* shadow = nullptr;
    float toSun[3] = {};
    uint32_t width = 0, height = 0;
    float worldToView[16] = {}, worldToViewPrev[16] = {};   // column-major, vector is a column
    float viewToClip[16] = {}, viewToClipPrev[16] = {};     // not jittered
    float jitter[2] = {0, 0}, jitterPrev[2] = {0, 0};       // pixels
    uint32_t frameIndex = 0;
    bool reset = false;
    float frameMs = 16.6f;
};

class Nrd {
public:
    static Result<std::unique_ptr<Nrd>> create(rhi::Device& device, bool sigma);
    ~Nrd();
    Nrd(const Nrd&) = delete;
    Nrd& operator=(const Nrd&) = delete;

    /// Records the denoise of one frame into `cmd`.
    Result<void> denoise(nvrhi::ICommandList* cmd, const NrdFrame& frame);

private:
    explicit Nrd(rhi::Device& device);
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::render
