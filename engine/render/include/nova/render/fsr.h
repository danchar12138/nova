#pragma once

// AMD FidelityFX Super Resolution 3.1 through the ffx-api DLLs (PLAN sections 4.7 and 12.8): the upscaler for GPUs without DLSS.
// The loader DLL is opened at run time, so a machine without the FidelityFX DLLs still runs: `create` reports why FSR is off and
// the engine uses its own TAA. Runs on the render thread. FSR frame generation is not used (ADR 0008).

#include <nvrhi/nvrhi.h>

#include <filesystem>
#include <memory>
#include <string>

#include "nova/core/result.h"
#include "nova/render/streamline.h"   // FrameInputs and UpscaleQuality, shared by every upscaler
#include "nova/rhi/device.h"

namespace nova::render {

class Fsr {
public:
    /// Loads the FidelityFX loader DLL from `dllDir`; the upscale context is created at the first dispatch.
    static Result<std::unique_ptr<Fsr>> create(const std::filesystem::path& dllDir, rhi::Device& device);
    ~Fsr();
    Fsr(const Fsr&) = delete;
    Fsr& operator=(const Fsr&) = delete;

    /// Per-dimension upscale ratio of a quality preset (quality 1.5, balanced 1.7, performance 2.0, ultra 3.0, dlaa 1.0).
    static float ratio(UpscaleQuality quality);
    /// Records the upscale of `in.color` (render size) into `in.output` (display size) in `cmd`. The caller must invalidate the
    /// command list state afterwards (FidelityFX records raw D3D12 commands).
    Result<void> dispatch(nvrhi::ICommandList* cmd, const FrameInputs& in);
    const std::string& version() const;

private:
    Fsr();
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::render
