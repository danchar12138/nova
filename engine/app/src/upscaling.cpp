#include "nova/app/upscaling.h"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <format>

#include "nova/core/log.h"
#include "nova/platform/system.h"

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

/// Decodes the values and textures of a "streamline.frame" / "fsr.frame" native command.
bool parseFrame(const gpu::NativeCall& call, render::FrameInputs& in) {
    if (!call.values || call.values->size() < frame_values::Count) return false;
    const std::vector<double>& v = *call.values;
    in = render::FrameInputs{};
    in.frame = call.frame;
    auto tex = [&](size_t slot) { return slot < call.textures.size() ? call.textures[slot] : nullptr; };
    in.color = tex(frame_textures::Color);
    in.depth = tex(frame_textures::Depth);
    in.motion = tex(frame_textures::Motion);
    in.output = tex(frame_textures::Output);
    in.hudless = tex(frame_textures::Hudless);
    in.ui = tex(frame_textures::Ui);
    in.diffuseAlbedo = tex(frame_textures::DiffuseAlbedo);
    in.specularAlbedo = tex(frame_textures::SpecularAlbedo);
    in.normals = tex(frame_textures::Normals);
    const uint32_t flags = static_cast<uint32_t>(v[frame_values::Flags]);
    in.upscale = (flags & 1u) != 0;
    in.reset = (flags & 2u) != 0;
    in.userInterface = (flags & 4u) != 0;
    in.denoise = (flags & 8u) != 0 && in.diffuseAlbedo && in.specularAlbedo && in.normals;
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
    copy(in.worldToView, frame_values::WorldToView, 16);
    copy(in.viewToWorld, frame_values::ViewToWorld, 16);
    return true;
}

}  // namespace

Upscaling::~Upscaling() = default;

std::unique_ptr<Upscaling> Upscaling::create(const RunOptions& options, const platform::AdapterInfo& adapter, const std::filesystem::path& pluginDir) {
    std::unique_ptr<Upscaling> self(new Upscaling());
    self->options_ = options;
    self->pluginDir_ = pluginDir;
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
    const bool wantsFsr = options_.upscaler == UpscalerMode::Auto || options_.upscaler == UpscalerMode::Fsr;
    if (wantsFsr && effective_ != "dlss") {
        auto created = render::Fsr::create(pluginDir_, device);
        if (created) {
            fsr_ = created.takeValue();
            effective_ = "fsr";
        } else if (options_.upscaler == UpscalerMode::Fsr) {
            log::warn(err::UPSCALE_3, "fsr", "upscaler=fsr is not available ({}); using the engine's TAA", created.error().message);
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
    j["rr"] = streamline_ && effective_ == "dlss" && streamline_->features().dlssRr;
    return j.dump();
}

std::string Upscaling::reportJson() const {
    nlohmann::json j = nlohmann::json::parse(configJson());
    j["requested"] = upscalerName(options_.upscaler);
    j["streamline"] = streamline_ != nullptr;
    j["fsr"] = fsr_ ? fsr_->version() : std::string();
    if (!streamlineError_.empty()) j["streamline_error"] = streamlineError_;
    if (streamline_) {
        const auto& f = streamline_->features();
        j["features"] = {{"version", f.version}, {"dlss", f.dlss}, {"dlss_rr", f.dlssRr}, {"frame_generation", f.frameGeneration}, {"reflex", f.reflex},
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
    auto report = [this](const char* what, uint64_t frame, const Error& error) {
        // The same failure repeats every frame: report the first few, then every 300th.
        if (errorCount_++ < 5 || errorCount_ % 300 == 0) log::warn(*error.code, what, "frame {}: {}", frame, error.message);
    };
    gpu.registerNative("streamline.frame", [this, report](const gpu::NativeCall& call) {
        render::FrameInputs in;
        if (!streamline_ || !parseFrame(call, in)) return;
        if (auto r = streamline_->record(call.cmd, in); !r) report("streamline", call.frame, r.error());
    });
    gpu.registerNative("nrd.denoise", [this, report, &gpu](const gpu::NativeCall& call) {
        // textures: motion, normal+roughness, view z, diffuse in, specular in, diffuse out, specular out.
        // values: width, height, frame index, reset, frame ms, jitter (2), previous jitter (2), world->view, previous world->view, view->clip, previous view->clip.
        if (!call.values || call.values->size() < 73 || call.textures.size() < 7) return;
        if (!nrd_) {
            if (!gpu.rhiDevice()) return;
            auto created = render::Nrd::create(*gpu.rhiDevice());
            if (!created) {
                report("nrd", call.frame, created.error());
                return;
            }
            nrd_ = created.takeValue();
        }
        const std::vector<double>& v = *call.values;
        render::NrdFrame in;
        in.motion = call.textures[0];
        in.normalRoughness = call.textures[1];
        in.viewZ = call.textures[2];
        in.diffuseIn = call.textures[3];
        in.specularIn = call.textures[4];
        in.diffuseOut = call.textures[5];
        in.specularOut = call.textures[6];
        in.width = static_cast<uint32_t>(v[0]);
        in.height = static_cast<uint32_t>(v[1]);
        in.frameIndex = static_cast<uint32_t>(v[2]);
        in.reset = v[3] != 0.0;
        in.frameMs = static_cast<float>(v[4]);
        for (int i = 0; i < 2; ++i) {
            in.jitter[i] = static_cast<float>(v[5 + i]);
            in.jitterPrev[i] = static_cast<float>(v[7 + i]);
        }
        for (int i = 0; i < 16; ++i) {
            in.worldToView[i] = static_cast<float>(v[9 + i]);
            in.worldToViewPrev[i] = static_cast<float>(v[25 + i]);
            in.viewToClip[i] = static_cast<float>(v[41 + i]);
            in.viewToClipPrev[i] = static_cast<float>(v[57 + i]);
        }
        if (auto r = nrd_->denoise(call.cmd, in); !r) report("nrd", call.frame, r.error());
    });
    gpu.registerNative("fsr.frame", [this, report](const gpu::NativeCall& call) {
        render::FrameInputs in;
        if (!parseFrame(call, in)) return;
        if (fsr_) {
            if (auto r = fsr_->dispatch(call.cmd, in); !r) report("fsr", call.frame, r.error());
        }
        // Frame generation (DLSS-G) still needs the camera constants and tags of this frame.
        if (streamline_ && frameGeneration_ > 1) {
            in.upscale = false;
            if (auto r = streamline_->record(call.cmd, in); !r) report("streamline", call.frame, r.error());
        }
    });
}

int runStreamlineProbe(const std::vector<std::string>& args) {
    std::string adapterArg = "auto";
    for (const std::string& a : args) {
        if (a.rfind("adapter=", 0) == 0) adapterArg = a.substr(8);
    }
    auto request = platform::parseAdapterRequest(adapterArg);
    std::vector<platform::AdapterInfo> adapters = platform::enumerateAdapters();
    auto selected = platform::selectAdapter(adapters, request.value());
    nlohmann::json out = {{"nova", "streamline"}};
    if (!selected) {
        out["result"] = "environment";
        out["exit"] = 4;
        out["message"] = selected.error().message;
        std::printf("%s\n", out.dump().c_str());
        return 4;
    }
    const platform::AdapterInfo adapter = selected.takeValue();
    out["adapter"] = adapter.name;
    out["vendor_id"] = adapter.vendorId;
    nlohmann::json features = {{"streamline", false}};
    if (adapter.vendorId != kNvidia) {
        features["reason"] = "not an NVIDIA GPU: DLSS, frame generation and Reflex need one (FSR runs on any GPU)";
    } else {
        render::StreamlineDesc sd;
        sd.pluginDir = platform::exeDir();
        sd.logDir = std::filesystem::temp_directory_path() / "nova-streamline-probe";
        auto created = render::Streamline::create(sd);
        if (!created) {
            features["reason"] = created.error().message;
        } else {
            std::unique_ptr<render::Streamline> sl = created.takeValue();
            rhi::DeviceDesc dd;
            dd.adapter = adapter;
            dd.createFactory = sl->createFactory();
            dd.createDevice = sl->createDevice();
            render::Streamline* raw = sl.get();
            dd.onDeviceCreated = [raw](ID3D12Device* device) { raw->setDevice(device); };
            auto device = rhi::Device::create(dd);
            if (!device) {
                features["reason"] = device.error().message;
            } else {
                std::unique_ptr<rhi::Device> dev = device.takeValue();
                if (auto r = sl->attach(*dev); !r) {
                    features["reason"] = r.error().message;
                } else {
                    const render::StreamlineFeatures& f = sl->features();
                    features = {{"streamline", true}, {"version", f.version},
                                {"dlss", {{"supported", f.dlss}, {"reason", f.dlssReason}}},
                                {"frame_generation", {{"supported", f.frameGeneration}, {"reason", f.frameGenerationReason}}},
                                {"reflex", {{"supported", f.reflex}, {"reason", f.reflexReason}}}};
                    if (f.dlss) {
                        nlohmann::json modes = nlohmann::json::object();
                        const std::pair<const char*, render::UpscaleQuality> table[] = {
                            {"dlaa", render::UpscaleQuality::Dlaa}, {"quality", render::UpscaleQuality::Quality}, {"balanced", render::UpscaleQuality::Balanced},
                            {"performance", render::UpscaleQuality::Performance}, {"ultra", render::UpscaleQuality::UltraPerformance}};
                        for (const auto& [name, quality] : table) {
                            uint32_t w = 0, h = 0;
                            if (sl->optimalRenderSize(quality, 3840, 2160, &w, &h)) modes[name] = std::format("{}x{}", w, h);
                        }
                        features["dlss"]["render_size_for_3840x2160"] = modes;
                    }
                }
                sl.reset();
                dev->shutdown();
            }
        }
    }
    out["features"] = features;
    out["result"] = "ok";
    out["exit"] = 0;
    std::printf("%s\n", out.dump().c_str());
    return 0;
}

}  // namespace nova::app
