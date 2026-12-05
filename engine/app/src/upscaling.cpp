#include "nova/app/upscaling.h"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <format>

#include "nova/core/log.h"

namespace nova::app {
namespace {

render::UpscaleQuality qualityFromName(const std::string& name) {
    if (name == "dlaa") return render::UpscaleQuality::Dlaa;
    if (name == "balanced") return render::UpscaleQuality::Balanced;
    if (name == "performance") return render::UpscaleQuality::Performance;
    if (name == "ultra") return render::UpscaleQuality::UltraPerformance;
    return render::UpscaleQuality::Quality;
}

const char* upscalerName(UpscalerMode mode) {
    switch (mode) {
        case UpscalerMode::Auto: return "auto";
        case UpscalerMode::Dlss: return "dlss";
        case UpscalerMode::Fsr: return "fsr";
        case UpscalerMode::Taa: return "taa";
        default: return "off";
    }
}

constexpr uint32_t kNvidia = 0x10DE;

}  // namespace

Upscaling::~Upscaling() = default;

std::unique_ptr<Upscaling> Upscaling::create(const RunOptions& options, const platform::AdapterInfo& adapter, const std::filesystem::path& pluginDir) {
    std::unique_ptr<Upscaling> self(new Upscaling());
    self->options_ = options;
    self->adapter_ = adapter;
    const bool wantsDlss = options.upscaler == UpscalerMode::Auto || options.upscaler == UpscalerMode::Dlss;
    const bool needsStreamline = !options.headless && (wantsDlss || options.frameGeneration > 1 || options.reflex);
    if (!needsStreamline) return self;
    if (adapter.vendorId != kNvidia) {
        self->streamlineError_ = "the adapter is not an NVIDIA GPU";
        return self;
    }
    render::StreamlineDesc sd;
    sd.pluginDir = pluginDir;
    sd.logDir = options.novaDir() / "logs";
    auto created = render::Streamline::create(sd);
    if (!created) {
        self->streamlineError_ = created.error().message;
        log::warn(*created.error().code, "streamline", "{}", created.error().message);
        return self;
    }
    self->streamline_ = created.takeValue();
    return self;
}

void Upscaling::configureDevice(rhi::DeviceDesc& desc) const {
    if (!streamline_) return;
    desc.createFactory = streamline_->createFactory();
    desc.createDevice = streamline_->createDevice();
    render::Streamline* sl = streamline_.get();
    desc.onDeviceCreated = [sl](ID3D12Device* device) { sl->setDevice(device); };
}

void Upscaling::attach(rhi::Device& device) {
    const bool wantsDlss = options_.upscaler == UpscalerMode::Auto || options_.upscaler == UpscalerMode::Dlss;
    if (streamline_) {
        if (auto r = streamline_->attach(device); !r) {
            log::warn(*r.error().code, "streamline", "{}", r.error().message);
            streamlineError_ = r.error().message;
            streamline_.reset();   // the proxied device keeps working without the plugins
        }
    }
    const render::StreamlineFeatures* f = streamline_ ? &streamline_->features() : nullptr;
    auto why = [&](const std::string& featureReason) {
        return f ? featureReason : streamlineError_.empty() ? std::string("Streamline is off") : streamlineError_;
    };

    // Upscaler: an explicit request that cannot be met is reported, then the next best option runs (never a dialog, never a stop).
    effective_ = options_.upscaler == UpscalerMode::Off ? "off" : "taa";
    if (wantsDlss) {
        if (f && f->dlss) {
            effective_ = "dlss";
        } else if (options_.upscaler == UpscalerMode::Dlss) {
            log::warn(err::UPSCALE_3, "streamline", "upscaler=dlss is not available ({}); using the engine's TAA", why(f ? f->dlssReason : ""));
        }
    }
    quality_ = options_.quality;
    frameGeneration_ = options_.frameGeneration;
    reflex_ = options_.reflex;
    if (frameGeneration_ > 1) {
        if (!f || !f->frameGeneration) {
            log::warn(err::UPSCALE_3, "streamline", "framegen={}x is not available ({}); frame generation is off", frameGeneration_,
                      why(f ? f->frameGenerationReason : ""));
            frameGeneration_ = 1;
        }
    }
    if (frameGeneration_ > 1) reflex_ = true;   // frame generation requires Reflex markers
    if (reflex_ && (!f || !f->reflex)) {
        log::warn(err::UPSCALE_3, "streamline", "reflex=on is not available ({}); latency is not reduced", why(f ? f->reflexReason : ""));
        reflex_ = false;
        frameGeneration_ = 1;
    }
    if (streamline_) {
        streamline_->setUpscale(effective_ == "dlss" ? qualityFromName(quality_) : render::UpscaleQuality::Off);
        streamline_->setFrameGeneration(frameGeneration_);
        streamline_->setReflex(reflex_);
    }
    log::info("app", "upscaler={} (requested {}), quality={}, frame generation {}x, reflex {}", effective_, upscalerName(options_.upscaler), quality_,
              frameGeneration_, reflex_ ? "on" : "off");
}

std::string Upscaling::configJson() const {
    nlohmann::json j = {{"upscaler", effective_}, {"quality", quality_}, {"frameGeneration", frameGeneration_}, {"reflex", reflex_}};
    return j.dump();
}

std::string Upscaling::reportJson() const {
    nlohmann::json j = nlohmann::json::parse(configJson());
    j["requested"] = upscalerName(options_.upscaler);
    j["streamline"] = streamline_ != nullptr;
    if (!streamlineError_.empty()) j["streamline_error"] = streamlineError_;
    if (streamline_) {
        const auto& f = streamline_->features();
        j["features"] = {{"version", f.version}, {"dlss", f.dlss}, {"frame_generation", f.frameGeneration}, {"reflex", f.reflex},
                         {"max_generated_frames", f.maxGeneratedFrames}};
    }
    return j.dump();
}

std::string Upscaling::serviceReply(const std::string& request) {
    nlohmann::json req = nlohmann::json::parse(request, nullptr, false);
    if (req.is_discarded() || !req.is_object()) return "{\"error\":\"request must be a JSON object\"}";
    const std::string op = req.value("op", "info");
    if (op == "info") return reportJson();
    if (op == "optimal") {
        uint32_t w = 0, h = 0;
        const uint32_t ow = req.value("width", 0u), oh = req.value("height", 0u);
        if (streamline_ && effective_ == "dlss" && streamline_->optimalRenderSize(qualityFromName(req.value("quality", quality_)), ow, oh, &w, &h)) {
            return nlohmann::json({{"width", w}, {"height", h}}).dump();
        }
        return nlohmann::json({{"width", ow}, {"height", oh}}).dump();
    }
    if (op == "set") {
        if (req.contains("quality")) {
            quality_ = req["quality"].get<std::string>();
            if (streamline_ && effective_ == "dlss") streamline_->setUpscale(qualityFromName(quality_));
        }
        if (req.contains("frameGeneration") && streamline_) {
            frameGeneration_ = streamline_->features().frameGeneration ? std::clamp<uint32_t>(req["frameGeneration"].get<uint32_t>(), 1, 4) : 1;
            streamline_->setFrameGeneration(frameGeneration_);
            if (frameGeneration_ > 1) reflex_ = true;
        }
        if (req.contains("reflex") && streamline_ && streamline_->features().reflex) {
            reflex_ = req["reflex"].get<bool>() || frameGeneration_ > 1;
            streamline_->setReflex(reflex_);
        }
        return configJson();
    }
    return nlohmann::json({{"error", "unknown op '" + op + "'"}}).dump();
}

void Upscaling::registerWith(gpu::Gpu& gpu) {
    gpu.registerService("upscaler", [this](const std::string& request) { return serviceReply(request); });
    gpu.registerNative("streamline.frame", [this](const gpu::NativeCall& call) {
        if (!streamline_ || !call.values || call.values->size() < frame_values::Count) return;
        const std::vector<double>& v = *call.values;
        render::FrameInputs in;
        in.frame = call.frame;
        auto tex = [&](size_t slot) { return slot < call.textures.size() ? call.textures[slot] : nullptr; };
        in.color = tex(frame_textures::Color);
        in.depth = tex(frame_textures::Depth);
        in.motion = tex(frame_textures::Motion);
        in.output = tex(frame_textures::Output);
        in.hudless = tex(frame_textures::Hudless);
        in.ui = tex(frame_textures::Ui);
        const uint32_t flags = static_cast<uint32_t>(v[frame_values::Flags]);
        in.upscale = (flags & 1u) != 0;
        in.reset = (flags & 2u) != 0;
        in.renderWidth = static_cast<uint32_t>(v[frame_values::RenderWidth]);
        in.renderHeight = static_cast<uint32_t>(v[frame_values::RenderHeight]);
        in.outputWidth = static_cast<uint32_t>(v[frame_values::OutputWidth]);
        in.outputHeight = static_cast<uint32_t>(v[frame_values::OutputHeight]);
        in.jitter[0] = static_cast<float>(v[frame_values::JitterX]);
        in.jitter[1] = static_cast<float>(v[frame_values::JitterY]);
        in.preExposure = static_cast<float>(v[frame_values::PreExposure]);
        in.nearZ = static_cast<float>(v[frame_values::Near]);
        in.farZ = static_cast<float>(v[frame_values::Far]);
        in.fovY = static_cast<float>(v[frame_values::FovY]);
        in.aspect = static_cast<float>(v[frame_values::Aspect]);
        auto copy = [&](float* dst, size_t at, size_t n) { for (size_t i = 0; i < n; ++i) dst[i] = static_cast<float>(v[at + i]); };
        copy(in.cameraPos, frame_values::CameraPos, 3);
        copy(in.cameraUp, frame_values::CameraUp, 3);
        copy(in.cameraRight, frame_values::CameraRight, 3);
        copy(in.cameraFwd, frame_values::CameraFwd, 3);
        copy(in.viewToClip, frame_values::ViewToClip, 16);
        copy(in.clipToView, frame_values::ClipToView, 16);
        copy(in.clipToPrevClip, frame_values::ClipToPrevClip, 16);
        copy(in.prevClipToClip, frame_values::PrevClipToClip, 16);
        if (auto r = streamline_->record(call.cmd, in); !r) {
            // The same failure repeats every frame: report the first few, then every 300th.
            if (errorCount_++ < 5 || errorCount_ % 300 == 0) {
                log::warn(*r.error().code, "streamline", "frame {}: {}", call.frame, r.error().message);
            }
        }
    });
}

}  // namespace nova::app
