#include "nova/app/upscaling.h"

#include <algorithm>
#include <format>
#include <nlohmann/json.hpp>

#include "nova/core/log.h"
#include "nova/platform/system.h"
#include "nova/render/nrd.h"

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
    in.denoise = (flags & 8u) != 0;
    if (in.denoise && (!in.diffuseAlbedo || !in.specularAlbedo || !in.normals)) return false;
    if (!in.color || !in.depth || !in.motion || (in.upscale && !in.output)) return false;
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
    const bool wantsDlss = options.upscaler == UpscalerMode::Dlss;
    const bool needsStreamline = !options.headless && (wantsDlss || options.frameGeneration > 1 || options.reflex);
    if (!needsStreamline) {
        if (options.headless && (wantsDlss || options.frameGeneration > 1 || options.reflex)) self->streamlineError_ = "headless mode does not initialize Streamline";
        return self;
    }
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

Result<void> Upscaling::attach(rhi::Device& device) {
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

    // upscaler=auto selects the documented stable backend independently of hardware.
    effective_ = options_.upscaler == UpscalerMode::Auto ? "taa" : upscalerName(options_.upscaler);
    if (effective_ == "dlss" && (!f || !f->dlss)) {
        return makeError(err::UPSCALE_3, std::format("upscaler=dlss is not available ({})", why(f ? f->dlssReason : "")));
    }
    if (options_.denoiser == "rr" && (effective_ != "dlss" || !f || !f->dlssRr)) {
        return makeError(err::RENDER_4, "denoiser=rr requires upscaler=dlss with ray reconstruction support");
    }
    if (effective_ == "fsr") {
        auto created = render::Fsr::create(pluginDir_, device);
        if (!created) return makeError(err::UPSCALE_3, "upscaler=fsr is not available: " + created.error().message);
        fsr_ = created.takeValue();
    }
    quality_ = options_.quality;
    frameGeneration_ = options_.frameGeneration;
    reflex_ = options_.reflex || frameGeneration_ > 1;
    if (frameGeneration_ > 1 && (!f || !f->frameGeneration)) {
        return makeError(err::UPSCALE_3, std::format("framegen={}x is not available ({})", frameGeneration_, why(f ? f->frameGenerationReason : "")));
    }
    if (reflex_ && (!f || !f->reflex)) {
        return makeError(err::UPSCALE_3, std::format("reflex=on is not available ({})", why(f ? f->reflexReason : "")));
    }
    if (streamline_) {
        if (auto r = streamline_->setFrameGeneration(frameGeneration_); !r) return r;
        streamline_->setUpscale(effective_ == "dlss" ? qualityFromName(quality_) : render::UpscaleQuality::Off);
        streamline_->setReflex(reflex_);
    }
    log::info("app", "upscaler={} (requested {}), quality={}, frame generation {}x, reflex {}", effective_, upscalerName(options_.upscaler), quality_,
              frameGeneration_, reflex_ ? "on" : "off");
    return {};
}

std::string Upscaling::configJson() const {
    nlohmann::json j = {{"upscaler", effective_}, {"quality", quality_}, {"frameGeneration", frameGeneration_}, {"reflex", reflex_}};
    j["denoiser"] = options_.denoiser == "rr" ? "rr" : "nrd";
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
                         {"max_generated_frames", streamline_->maxGeneratedFrames()}};
    }
    return j.dump();
}

std::string Upscaling::serviceReply(const std::string& request) {
    nlohmann::json req = nlohmann::json::parse(request, nullptr, false);
    auto reject = [](const std::string& reason) {
        return nlohmann::json({{"error", err::UPSCALE_3.str()}, {"message", reason}}).dump();
    };
    if (!req.is_object() || (req.contains("op") && !req["op"].is_string())) return reject("expected object with string op");
    const std::string op = req.value("op", "info");
    if (op == "info") return reportJson();
    if (op != "optimal" && op != "set") return reject("unknown op '" + op + "'");
    const auto q = req.contains("quality") ? req["quality"] : nlohmann::json(quality_);
    if (q != "dlaa" && q != "quality" && q != "balanced" && q != "performance" && q != "ultra") return reject("invalid quality");
    const auto quality = q.get<std::string>();
    if (op == "optimal") {
        uint32_t w = 0, h = 0;
        if (!req["width"].is_number_unsigned() || !req["height"].is_number_unsigned() || req["width"] > UINT32_MAX || req["height"] > UINT32_MAX ||
            req["width"] == 0 || req["height"] == 0) return reject("expected positive pixel dimensions");
        if (!streamline_ || effective_ != "dlss" || !streamline_->optimalRenderSize(qualityFromName(quality), req["width"], req["height"], &w, &h)) {
            return reject("DLSS optimal render size is unavailable");
        }
        return nlohmann::json({{"width", w}, {"height", h}}).dump();
    }
    for (auto it = req.begin(); it != req.end(); ++it) {
        if (it.key() != "op" && it.key() != "quality" && it.key() != "frameGeneration" && it.key() != "reflex") return reject("unknown setting: " + it.key());
    }
    const auto fg = req.contains("frameGeneration") ? req["frameGeneration"] : nlohmann::json(frameGeneration_);
    if (!fg.is_number_unsigned() || fg < 1 || fg > 4) return reject("frameGeneration must be an integer in 1..4");
    const auto frames = fg.get<uint32_t>();
    if (req.contains("reflex") && !req["reflex"].is_boolean()) return reject("reflex must be boolean");
    const bool reflex = req.value("reflex", reflex_ || frames > 1);
    if (frames > 1 && !reflex) return reject("frame generation requires Reflex");
    if (frames > 1 && !streamline_) return reject("frame generation requires Streamline");
    if (reflex && (!streamline_ || !streamline_->features().reflex)) return reject("Reflex is unavailable");
    // No mutation until all fields and the latest hardware limit have been checked.
    if (streamline_) {
        if (auto r = streamline_->setFrameGeneration(frames); !r) return reject(r.error().message);
        if (effective_ == "dlss") streamline_->setUpscale(qualityFromName(quality));
        streamline_->setReflex(reflex);
    }
    frameGeneration_ = frames;
    reflex_ = reflex;
    quality_ = quality;
    return configJson();
}

void Upscaling::fail(const Error& error) {
    if (failure()) return;
    firstError_ = error;
    log::error(*error.code, "upscaling", "{}", error.message);
    failed_.store(true);
}

void Upscaling::checkPresentedFrame() {
    if (!streamline_) return;
    const auto frames = streamline_->frameGeneration();
    const auto limit = streamline_->maxGeneratedFrames();
    if (!render::Streamline::validFrameCount(frames, limit)) {
        fail(makeError(err::UPSCALE_3, std::format("framegen={}x exceeds the reported GPU limit of {}x", frames, limit + 1)));
    }
    if (const auto& error = streamline_->presentationError(); error.code) fail(error);
    if (streamline_->reflexFailed()) fail(makeError(err::UPSCALE_2, "slReflexSetOptions failed"));
}

void Upscaling::registerWith(gpu::Gpu& gpu) {
    gpu.registerService("upscaler", [this](const std::string& request) { return serviceReply(request); });
    auto report = [this](const char* what, const gpu::NativeCall& call, const Error& error) {
        call.result.status = gpu::NativeResult::Status::Failed;
        call.result.error = error.code->str();
        fail(makeError(*error.code, std::format("{} frame {}: {}", what, call.frame, error.message)));
    };
    gpu.registerNative("streamline.frame", [this, report](const gpu::NativeCall& call) {
        render::FrameInputs in;
        if (!streamline_)
            return report("streamline", call, makeError(err::UPSCALE_3, "Streamline was not initialized"));
        if (!parseFrame(call, in))
            return report("streamline", call, makeError(err::UPSCALE_2, "incomplete frame inputs or RR guides"));
        // Frame generation/tagging alone does not write the upscaled output. Only DLSS/RR evaluation owns slot 3.
        if (in.upscale || in.denoise)
            call.declareOutputs({frame_textures::Output});
        if (auto r = streamline_->record(call.cmd, in); !r)
            return report("streamline", call, r.error());
        // A Streamline call can be tagging only or a no-op during shutdown. Do not claim output from its return code.
        call.result.status = gpu::NativeResult::Status::ReturnedOk;
    });
    gpu.registerNative("nrd.denoise", [report, &gpu](const gpu::NativeCall& call) {
        // textures: motion, normal+roughness, view z, diffuse in, specular in, diffuse out, specular out, optional
        // penumbra and shadow history. values: width, height, frame index, reset, frame ms, jitter (2), previous jitter
        // (2), world->view, previous world->view, view->clip, previous view->clip, optional world direction to the sun.
        // Optional trailing confidence applies to both lobes in previous-frame coordinates.
        const auto count = call.textures.size();
        const bool confidence = count == 8 || count == 10;
        const bool sigma = count == 9 || count == 10;
        if (!call.values || call.values->size() < (sigma ? 76u : 73u) || (count < 7 || count > 10) ||
            std::any_of(call.textures.begin(), call.textures.end(), [](const auto& t) { return !t; })) {
            return report("nrd", call, makeError(err::RENDER_4, "incomplete denoiser inputs"));
        }
        // The diffuse output lives for exactly one view and resolution, including queued frames.
        auto* history = call.textureState(5);
        if (!history)
            return report("nrd", call, makeError(err::RENDER_4, "missing denoiser output"));
        if (!*history) {
            if (!gpu.rhiDevice())
                return report("nrd", call, makeError(err::RENDER_4, "missing RHI device"));
            auto created = render::Nrd::create(*gpu.rhiDevice(), sigma);
            if (!created) {
                report("nrd", call, created.error());
                return;
            }
            *history = created.takeValue();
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
        if (confidence)
            in.confidence = call.textures.back();
        if (sigma) {
            in.penumbra = call.textures[7];
            in.shadow = call.textures[8];
            for (int i = 0; i < 3; ++i) in.toSun[i] = static_cast<float>(v[73 + i]);
        }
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
        call.declareOutputs({5, 6});
        if (sigma)
            call.declareOutputs({8});
        if (auto r = std::static_pointer_cast<render::Nrd>(*history)->denoise(call.cmd, in); !r)
            return report("nrd", call, r.error());
        call.result.status = gpu::NativeResult::Status::ReturnedOk;
        call.result.outputs = {5, 6};
        call.result.inputs = {0, 1, 2, 3, 4};
        if (sigma) {
            call.result.inputs.push_back(7);
            call.result.inputs.push_back(8);  // SIGMA reads the previous stabilized shadow before replacing it.
            call.result.outputs.push_back(8);
        }
    });
    gpu.registerNative("fsr.frame", [this, report](const gpu::NativeCall& call) {
        render::FrameInputs in;
        if (!fsr_)
            return report("fsr", call, makeError(err::UPSCALE_3, "FSR was not initialized"));
        if (!parseFrame(call, in) || in.denoise)
            return report("fsr", call, makeError(err::UPSCALE_2, "invalid FSR frame inputs"));
        call.declareOutputs({frame_textures::Output});
        if (auto r = fsr_->dispatch(call.cmd, in); !r)
            return report("fsr", call, r.error());
        // Frame generation (DLSS-G) still needs the camera constants and tags of this frame.
        if (streamline_ && streamline_->frameGeneration() > 1) {
            in.upscale = false;
            if (auto r = streamline_->record(call.cmd, in); !r)
                return report("streamline", call, r.error());
        }
        call.result.status = gpu::NativeResult::Status::ReturnedOk;
        call.result.outputs = {frame_textures::Output};
        call.result.inputs = {frame_textures::Color, frame_textures::Depth, frame_textures::Motion};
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
