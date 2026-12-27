#include "nova/app/run.h"

#include <d3d12.h>
#include <psapi.h>

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <format>
#include <fstream>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <nlohmann/json.hpp>
#include <optional>
#include <thread>
#include <unordered_map>

#include "graph_timing.h"
#include "nova/app/frame_renderer.h"
#include "nova/app/options.h"
#include "nova/app/upscaling.h"
#include "nova/core/clock.h"
#include "nova/core/fatal.h"
#include "nova/core/fields.h"
#include "nova/core/image_io.h"
#include "nova/core/log.h"
#include "nova/core/pak.h"
#include "nova/core/profile.h"
#include "nova/core/tasks.h"
#include "nova/core/version.h"
#include "nova/ctl/server.h"
#include "nova/gpu/gpu.h"
#include "nova/input/replay.h"
#include "nova/platform/adapter.h"
#include "nova/platform/system.h"
#include "nova/platform/window.h"
#include "nova/rhi/device.h"
#include "nova/rhi/swapchain.h"
#include "nova/script/host.h"

namespace nova::app {
namespace {

// Hand-off between the game thread and the render thread: the game thread may run at most one frame ahead.
class PacketQueue {
public:
    void push(FramePacket packet) {
        std::unique_lock lock(mutex_);
        notFull_.wait(lock, [&] { return queue_.size() < 1 || closed_; });
        if (closed_) return;
        queue_.push_back(std::move(packet));
        notEmpty_.notify_one();
    }
    bool pop(FramePacket& out) {
        std::unique_lock lock(mutex_);
        notEmpty_.wait(lock, [&] { return !queue_.empty() || closed_; });
        if (queue_.empty()) return false;
        out = std::move(queue_.front());
        queue_.pop_front();
        notFull_.notify_one();
        return true;
    }
    void close() {
        std::lock_guard lock(mutex_);
        closed_ = true;
        notEmpty_.notify_all();
        notFull_.notify_all();
    }

private:
    std::mutex mutex_;
    std::condition_variable notEmpty_, notFull_;
    std::deque<FramePacket> queue_;
    bool closed_ = false;
};

double percentile(std::vector<double> values, double p) {
    if (values.empty()) return 0.0;
    std::sort(values.begin(), values.end());
    return values[static_cast<size_t>(p * static_cast<double>(values.size() - 1))];
}

std::string jsonPathArray(const std::vector<std::filesystem::path>& paths) {
    std::string out = "[";
    for (size_t i = 0; i < paths.size(); ++i) {
        out += std::format("{}\"{}\"", i ? "," : "", log::jsonEscape(paths[i].string()));
    }
    return out + "]";
}

const char* windowModeName(platform::WindowMode mode) {
    switch (mode) {
        case platform::WindowMode::Windowed:
            return "windowed";
        case platform::WindowMode::Borderless:
            return "borderless";
        case platform::WindowMode::Fullscreen:
            return "fullscreen";
    }
    return "unknown";
}

// The engine checkout (or install) that holds engine and the downloaded tools: the nearest ancestor of the executable
// directory that contains engine/index.ts.
std::filesystem::path findEngineRoot() {
    std::error_code ec;
    // A packaged game has no engine checkout: scripts and shaders come from the archive and the shader cache.
    if (pak::mounted()) return platform::exeDir();
    std::filesystem::path dir = platform::exeDir();
    for (int i = 0; i < 6 && !dir.empty(); ++i) {
        if (std::filesystem::exists(dir / "engine" / "index.ts", ec)) return dir;
        dir = dir.parent_path();
    }
    return {};
}

const nlohmann::json& controlMethods() {
    static const auto methods = nlohmann::json::parse(
#include "ctl.def"
    );
    return methods;
}

int printSummary(const std::string& result, int exitCode, const std::string& extra) {
    std::printf(
        "{\"nova\":\"run\",\"result\":\"%s\",\"exit\":%d,"
        R"("next":{"tools":["--help","--json"],"help":["run","-h","--json"],"runtime":["ctl","list"],"replay":["run","input","-h","--json"]},)"
        "\"assessment\":{\"scope\":\"technical-engineering\",\"product_quality_assessed\":false,"
        "\"product_quality_reviewer\":\"working-model\"}%s%s}\n",
        result.c_str(), exitCode, extra.empty() ? "" : ",", extra.c_str());
    std::fflush(stdout);
    return exitCode;
}

// Failure injection for startup and recovery tests. Present only in Debug and Dev builds.
void injectAtStart(const RunOptions& options, rhi::Device* device) {
    const std::string& kind = options.inject;
    if (kind.empty()) return;
    log::info("inject", "failure injection requested: {}", kind);
    if (kind == "sdl-error") {
        if (auto r = platform::Window::provokeSdlError(); !r) {
            fatal(err::PLATFORM_1, "inject", r.error().message);
        }
    } else if (kind == "d3d-error" && device) {
        // A zero-sized buffer is invalid; with the debug layer on, D3D12 also logs a validation error.
        D3D12_HEAP_PROPERTIES heap{};
        heap.Type = D3D12_HEAP_TYPE_DEFAULT;
        D3D12_RESOURCE_DESC desc{};
        desc.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
        desc.Width = 0;
        desc.Height = 1;
        desc.DepthOrArraySize = 1;
        desc.MipLevels = 1;
        desc.SampleDesc.Count = 1;
        desc.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
        ID3D12Resource* resource = nullptr;
        HRESULT hr = device->native()->CreateCommittedResource(&heap, D3D12_HEAP_FLAG_NONE, &desc,
                                                               D3D12_RESOURCE_STATE_COMMON, nullptr,
                                                               __uuidof(ID3D12Resource), reinterpret_cast<void**>(&resource));
        if (FAILED(hr)) {
            fatal(err::GPU_2, "inject", std::format("D3D12 rejected an invalid call (HRESULT 0x{:08x})", static_cast<uint32_t>(hr)));
        }
        if (resource) resource->Release();
    } else if (kind == "access-violation" || kind == "abort" || kind == "terminate" || kind == "assert" || kind == "fatal") {
        platform::injectCrash(kind);
    }
    // "device-removed" is triggered in the frame loop.
}

int runProject(const std::vector<std::string>& args) {
    // ---- options -----------------------------------------------------------------------------------------------
    auto parsed = parseRunOptions(args);
    if (!parsed) {
        log::error(*parsed.error().code, "app", "{}", parsed.error().message);
        return printSummary("usage-error", 5, std::format("\"error\":\"{}\",\"message\":\"{}\"", parsed.error().code->str(),
                                                          log::jsonEscape(parsed.error().message)));
    }
    RunOptions options = parsed.takeValue();

    std::error_code ec;
    std::filesystem::create_directories(options.novaDir(), ec);
    platform::setCrashDir(options.novaDir() / "crash");
    log::Config logConfig;
    logConfig.runDir = options.novaDir();
    log::init(logConfig);
    log::info("app", "nova {} ({}) running '{}'{}", versionString(), buildConfigName(), options.projectName,
              options.headless ? " headless" : "");

    // A replay is read from the disk, or from the game archive of a packaged game (the path relative to the project folder names the entry).
    auto loadReplayAny = [&](const std::filesystem::path& file) -> Result<input::Replay> {
        std::error_code replayEc;
        if (pak::mounted() && !std::filesystem::exists(file, replayEc)) {
            const std::string entry = file.lexically_relative(options.project).generic_string();
            if (!entry.empty() && pak::mounted()->exists(entry)) {
                auto bytes = pak::mounted()->read(entry);
                if (!bytes) return bytes.error();
                return input::parseReplay(std::string(bytes.value().begin(), bytes.value().end()), entry);
            }
        }
        return input::loadReplay(file);
    };
    input::Replay replay;
    bool replayLoaded = false;
    if (!options.inputFile.empty()) {
        auto loaded = loadReplayAny(options.inputFile);
        if (!loaded) {
            log::error(*loaded.error().code, "app", "{}", loaded.error().message);
            return printSummary("usage-error", 5, std::format("\"error\":\"{}\",\"message\":\"{}\"", loaded.error().code->str(),
                                                              log::jsonEscape(loaded.error().message)));
        }
        replay = loaded.takeValue();
        replayLoaded = true;
    }
    // seed= and input= both imply deterministic mode: fixed 1/60 s steps and seeded randomness.
    const bool deterministic = options.deterministic || options.seedSet || replayLoaded;
    const uint64_t seed = options.seedSet ? options.seed : (replayLoaded && replay.hasSeed ? replay.seed : 0);

    // A later ctl replay can replace the input stream, not the startup random state.
    const char* seedSource = options.seedSet                  ? "option"
                             : replayLoaded && replay.hasSeed ? "replay"
                             : deterministic                  ? "default"
                                                              : "clock";
    auto summaryBase = [&](const std::string& adapterName) {
        return std::format("\"log\":\"{}\",\"adapter\":\"{}\"", log::jsonEscape(log::runLogPath().string()),
                           log::jsonEscape(adapterName));
    };

    // ---- adapter -----------------------------------------------------------------------------------------------
    auto request = platform::parseAdapterRequest(options.adapter);
    std::vector<platform::AdapterInfo> adapters = platform::enumerateAdapters();
    auto selected = platform::selectAdapter(adapters, request.value());
    if (!selected) {
        log::error(*selected.error().code, "gpu", "{}", selected.error().message);
        return printSummary("environment", 4, std::format("\"error\":\"{}\",\"message\":\"{}\",{}", selected.error().code->str(),
                                                          log::jsonEscape(selected.error().message), summaryBase("")));
    }
    const platform::AdapterInfo adapter = selected.takeValue();
    log::info("gpu", "adapter {}: {} ({} MB){}", adapter.index, adapter.name, adapter.dedicatedVramMB,
              adapter.integrated ? " integrated" : "");

    TaskSystem tasks;
    tasks.init();
    log::info("core", "task system started with {} threads", tasks.threadCount());

    // ---- window, device, swap chain ----------------------------------------------------------------------------
    std::unique_ptr<platform::Window> window;
    if (!options.headless) {
        platform::WindowDesc wd;
        wd.title = options.projectName;
        wd.width = options.width;
        wd.height = options.height;
        wd.mode = options.window;
        auto w = platform::Window::create(wd);
        if (!w) {
            fatal(*w.error().code, "platform", w.error().message);
        }
        window = w.takeValue();
    }
    if (options.inject == "sdl-error") {
        injectAtStart(options, nullptr);
    }

    // Streamline must load before the device: it proxies D3D12 and DXGI.
    std::unique_ptr<Upscaling> upscaling = Upscaling::create(options, adapter, platform::exeDir());
    rhi::DeviceDesc dd;
    dd.adapter = adapter;
    dd.validation = options.validation;
    dd.crashDir = options.novaDir() / "crash";
    upscaling->configureDevice(dd);
    auto created = rhi::Device::create(dd);
    if (!created) {
        fatal(*created.error().code, "gpu", created.error().message);
    }
    std::unique_ptr<rhi::Device> device = created.takeValue();
    if (options.validationExplicit && options.validation != rhi::ValidationMode::Off &&
        device->validation() == rhi::ValidationMode::Off) {
        // Explicit config over silent fallback: a run that asked for validation must not report a clean audit it never did.
        const std::string message =
            "validation=1 was requested but the D3D12 debug layer is unavailable; install the Windows optional feature "
            "'Graphics Tools' (provides DXGIDebug.dll) or run with validation=0";
        log::error(err::ENV_1, "gpu", "{}", message);
        device->shutdown();
        device.reset();
        window.reset();
        tasks.shutdown();
        log::shutdown();
        return printSummary("environment", 4, std::format("\"error\":\"{}\",\"message\":\"{}\",{}", err::ENV_1.str(),
                                                          log::jsonEscape(message), summaryBase(adapter.name)));
    }
    const rhi::ValidationMode effectiveValidation = device->validation();
    if (auto r = upscaling->attach(*device); !r) {
        const auto& error = r.error();
        log::error(*error.code, "upscaling", "{}", error.message);
        upscaling.reset();
        device->shutdown();
        device.reset();
        window.reset();
        tasks.shutdown();
        log::shutdown();
        return printSummary("environment", 4, std::format("\"error\":\"{}\",\"message\":\"{}\",{}", error.code->str(),
                                                          log::jsonEscape(error.message), summaryBase(adapter.name)));
    }
    injectAtStart(options, device.get());

    const auto startupWindow = window ? window->state() : platform::WindowState{};
    const uint32_t width = window ? startupWindow.width : options.width;
    const uint32_t height = window ? startupWindow.height : options.height;
    std::unique_ptr<rhi::SwapChain> swapChain;
    bool displayHdr = false;
    if (window) {
        rhi::SwapChainDesc sd;
        sd.hwnd = window->nativeHandle();
        sd.width = width;
        sd.height = height;
        auto sc = rhi::SwapChain::create(*device, sd);
        if (!sc) {
            fatal(*sc.error().code, "gpu", sc.error().message);
        }
        swapChain = sc.takeValue();
        displayHdr = swapChain->displayIsHdr();
    }
    log::info("presentation", "{} {}x{} -> initial target {}x{}",
              options.headless ? "headless" : windowModeName(options.window), options.width, options.height, width,
              height);
    bool hdr = options.hdr == HdrMode::On || options.hdr == HdrMode::Pq || (options.hdr == HdrMode::Auto && displayHdr);
    bool hdrPq = hdr && options.hdr == HdrMode::Pq;
    log::info("gpu", "display HDR10: {}, HDR render path: {}{}", displayHdr ? "yes" : "no", hdr ? "on" : "off", hdrPq ? " (HDR10 PQ)" : hdr ? " (scRGB)" : "");
    float displayPeakNits = 0.0f;
    if (swapChain) {
        const rhi::DisplayInfo di = swapChain->displayInfo();
        if (di.valid) {
            log::info("gpu", "display color space: {}, {} bits per color, luminance min {:.4f} / max {:.0f} / full-frame {:.0f} nits, primaries R({:.3f},{:.3f}) G({:.3f},{:.3f}) B({:.3f},{:.3f}) white({:.4f},{:.4f})",
                      di.colorSpace, di.bitsPerColor, di.minLuminance, di.maxLuminance, di.maxFullFrameLuminance, di.red[0], di.red[1], di.green[0],
                      di.green[1], di.blue[0], di.blue[1], di.white[0], di.white[1]);
            if (di.hdr10) displayPeakNits = di.maxLuminance;
        }
        if (hdr) {
            if (auto r = swapChain->enableHdr(hdrPq); !r) {
                log::warn(*r.error().code, "gpu", "HDR output unavailable, presenting SDR: {}", r.error().message);
                hdr = options.hdr == HdrMode::On || options.hdr == HdrMode::Pq;   // keep the HDR render targets (EXR / PQ PNG screenshots) when it was requested explicitly
            }
        }
    }

    // ---- scripts and the GPU layer: only projects with an entry module get them -------------------------------------
    const std::filesystem::path engineRoot = findEngineRoot();
    const bool hasScript = options.packaged ? pak::mounted()->exists("main.js") : std::filesystem::exists(options.project / options.entry, ec);
    std::unique_ptr<gpu::Gpu> gpuLayer;
    std::unique_ptr<script::Host> scriptHost;
    if (hasScript) {
        if (engineRoot.empty()) {
            fatal(err::ENV_1, "app", "cannot find the engine source next to the executable (looked in 6 parent directories)");
        }
        gpu::GpuDesc gd;
        gd.device = device.get();
        gd.pixel = options.pixel;
        gd.shaderDir = options.project / "shaders";
        gd.engineShaderDir = engineRoot / "shaders";
        gd.packagedShaders = options.packaged;
        if (options.hasShots || options.autoshot || effectiveValidation != rhi::ValidationMode::Off) {
            gd.nativeProbeLimit = 8;
            gd.nativeProbeBytes = 128ull * 1024 * 1024;
        }
        if (!options.packaged) {
            gd.shaderCacheDir = options.novaDir() / "shadercache";
            if (options.engineCache)
                gd.engineShaderCacheDir = engineRoot / "build" / "shadercache";
        }
        auto g = gpu::Gpu::create(gd);
        if (!g) {
            fatal(*g.error().code, "gpu", g.error().message);
        }
        gpuLayer = g.takeValue();
        upscaling->registerWith(*gpuLayer);
    }

    FrameRenderer::Desc rd;
    rd.gpu = gpuLayer.get();
    rd.clearColor = options.clearColor;
    rd.hdr = hdr;
    rd.hdrPq = hdrPq;
    rd.vsync = options.vsync;
    rd.streamline = upscaling->streamline();
    auto rendererResult = FrameRenderer::create(*device, swapChain.get(), width, height, rd);
    if (!rendererResult) {
        fatal(*rendererResult.error().code, "gpu", rendererResult.error().message);
    }
    std::unique_ptr<FrameRenderer> renderer = rendererResult.takeValue();

    // Continuous watched sessions (including headless ctl) may repair the script. Batch jobs must fail, even during
    // holdExit.
    const bool recoverScript = options.hotReload && !options.packaged && !options.frames && !options.autoshot &&
                               !options.hasShots && !options.simRun && options.inputFile.empty() &&
                               (!options.headless || options.ctlEnabled);
    Error scriptStartupError, mixError;
    std::ofstream mixStream;
    if (!hasScript && !options.packaged && options.entrySource != "default")
        scriptStartupError = makeError(err::SCRIPT_3, "missing entry: " + options.entry);
    if (hasScript) {
        script::HostConfig hc;
        hc.projectDir = options.project;
        hc.libDir = engineRoot / "engine";
        hc.cacheDir = options.novaDir() / "cache";
        hc.esbuildExe = engineRoot / "build" / "dependencies" / "esbuild" / "package" / "esbuild.exe";
        hc.exeDir = platform::exeDir();
        hc.entry = options.entry;
        hc.watch = options.hotReload && !options.packaged;
        hc.inspectPort = options.inspectPort;
        hc.deterministic = deterministic;
        hc.seed = seed;
        hc.hdr = hdr;
        hc.simRun = options.simRun;
        {
            // The renderer's own settings travel with the upscaler's: mode, spp, spf and the raw nova.json "render" section.
            auto cfg = nlohmann::json::parse(upscaling->configJson(), nullptr, false);
            if (!cfg.is_object()) cfg = nlohmann::json::object();
            cfg["mode"] = options.renderMode;
            cfg["packageModes"] = options.packageModes;
            const char* recording = std::getenv("NOVA_RECORD_BAKES");
            cfg["packageRecording"] = !options.packaged && recording && *recording;
            cfg["hdrFormat"] = hdrPq ? "pq" : "scrgb";
            cfg["displayPeakNits"] = displayPeakNits;
            cfg["spp"] = options.spp;
            cfg["spf"] = options.spf;
            cfg["view"] = options.view;
            cfg["adapter"] = {{"name", adapter.name}, {"vendorId", adapter.vendorId}, {"vramMB", adapter.dedicatedVramMB}, {"integrated", adapter.integrated}, {"software", adapter.software}};
            auto extra = nlohmann::json::parse(options.renderSection.empty() ? "{}" : options.renderSection, nullptr, false);
            cfg["extra"] = extra.is_object() ? extra : nlohmann::json::object();
            if (!options.denoiser.empty()) cfg["extra"]["denoiser"] = options.denoiser;
            if (!options.debugView.empty()) cfg["extra"]["debugView"] = options.debugView;
            if (!options.giMode.empty()) cfg["extra"]["giSwitch"] = options.giMode;
            if (!options.toneMapping.empty()) cfg["extra"]["toneMapping"] = options.toneMapping;
            if (options.paperWhiteNits > 0) cfg["extra"]["paperWhiteNits"] = options.paperWhiteNits;
            if (options.peakNits > 0) cfg["extra"]["peakNits"] = options.peakNits;
            hc.renderConfigJson = cfg.dump();
        }
        hc.windowWidth = width;
        hc.windowHeight = height;
#if !defined(NOVA_CONFIG_SHIPPING)
        hc.exposeGc = true;
#endif
        script::HostServices services;
        services.window = window.get();
        services.gpu = gpuLayer.get();
        services.tasks = &tasks;
        services.projectDir = options.project;
        if (options.packaged) services.userDir = options.novaDir();
        services.shadersChanged = [&](const std::vector<std::filesystem::path>& files) { gpuLayer->shadersChanged(files); };
        auto h = script::Host::create(hc, services);
        if (!h) {
            fatal(*h.error().code, "script", h.error().message);
        }
        scriptHost = h.takeValue();
        if (options.mix)
            scriptHost->beginAudioCapture();
        // A watched project can recover after an edit. Non-watching runs return the load error after normal teardown.
        if (auto loaded = scriptHost->load(); !loaded && !recoverScript)
            scriptStartupError = loaded.error();
    }

    // ---- control pipe, time control, input replay, shots -----------------------------------------------------------
    std::unique_ptr<ctl::Server> ctlServer;
    if (!options.crashTest.empty()) {
        log::info("app", "crash-test={}: crashing on purpose", options.crashTest);
        platform::injectCrash(options.crashTest);
    }
#if !defined(NOVA_CONFIG_SHIPPING)
    if (options.ctlEnabled && !scriptStartupError.code) {
        auto started = ctl::Server::start(options.novaDir());
        if (started) ctlServer = started.takeValue();
        else log::warn(*started.error().code, "ctl", "control pipe unavailable: {}", started.error().message);
    }
#endif
#if defined(NOVA_CONFIG_PROFILE)
    const bool ctlReadOnly = true;  // Profile builds expose observation only
#else
    const bool ctlReadOnly = false;
#endif

    struct ShotCallback {
        std::function<void(const std::string&, const std::vector<std::filesystem::path>&)> done;
    };
    struct ShotResult {
        uint64_t tag;
        std::vector<std::filesystem::path> files;
        std::string error;
    };
    std::string outputError;
    bool autoshotWritten = false;
    std::unordered_map<uint64_t, ShotCallback> shotCallbacks;
    uint64_t nextShotTag = 1;
    std::vector<ShotResult> completedShots;  // render thread -> game thread

    struct StepWait { uint64_t target; ctl::Request req; };
    std::vector<StepWait> stepWaits;

    // One contact-sheet capture: `shots=` on the command line or `capture` over ctl.
    struct CaptureJob {
        uint64_t start = 0, every = 0, count = 0, next = 0;
        size_t outstanding = 0;
        std::vector<ContactCell> cells;
        std::filesystem::path sheet;
        std::optional<ctl::Request> req;
        bool done = false;
        bool written = false;
        std::string error;
    };
    std::vector<std::unique_ptr<CaptureJob>> captures;
    auto addCapture = [&](uint64_t start, uint64_t count, uint64_t every, const std::filesystem::path& sheet,
                          std::optional<ctl::Request> req) {
        auto job = std::make_unique<CaptureJob>();
        job->start = start;
        job->count = count;
        job->every = every;
        job->sheet = sheet;
        job->req = std::move(req);
        captures.push_back(std::move(job));
    };
    if (options.hasShots) {
        const auto dir = options.shotsDir.empty() ? options.novaDir() / "shots" : options.shotsDir;
        addCapture(options.shotsStart, 1 + (options.shotsEnd - options.shotsStart) / options.shotsEvery,
                   options.shotsEvery, dir / "contact.png", std::nullopt);
    }

    struct TimeState {
        bool paused = false;
        double scale = 1.0;
        uint64_t stepRemaining = 0;
    } timeState;

    std::vector<platform::InputEvent> injectedInput;
    input::Recorder recorder;
    bool interactiveReplay = false;
    input::Replay* activeReplay = replayLoaded ? &replay : nullptr;
    size_t replayEventIndex = 0, replayCheckIndex = 0;
    uint64_t replayBase = 0;
    size_t replayEventsPlanned = replay.events.size(), replayChecksPlanned = replay.checks.size(), replayEventsQueued = 0;
    size_t replayFrameAck = 0, injectedQueued = 0, injectedFrameAck = 0, liveQueued = 0, liveFrameAck = 0;
    size_t livePaused = 0, liveSuppressed = 0;
    auto inputReport = [&]() -> nlohmann::json {
        return {{"stage", "script-frame-returned"},
                {"replay_active", activeReplay != nullptr},
                {"replay_last_frame",
                 activeReplay ? nlohmann::json(replayBase + activeReplay->lastFrame()) : nlohmann::json(nullptr)},
                {"startup_seed",
                 {{"source", seedSource}, {"value", deterministic ? nlohmann::json(seed) : nlohmann::json(nullptr)}}},
                {"replay", {{"queued", replayEventsQueued}, {"frame_ack", replayFrameAck}}},
                {"injected",
                 {{"queued", injectedQueued}, {"pending", injectedInput.size()}, {"frame_ack", injectedFrameAck}}},
                {"live",
                 {{"queued", liveQueued},
                  {"frame_ack", liveFrameAck},
                  {"discarded_paused", livePaused},
                  {"discarded_replay", liveSuppressed}}}};
    };
    struct CheckResult {
        uint64_t frame;
        std::string eval;
        nlohmann::json expected, actual;
        bool ok = false;
        std::string error;
    };
    std::vector<CheckResult> checkResults;

    // ---- frame loop: game thread (this one) produces packets, the render thread consumes them -------------------
    PacketQueue queue;
    std::vector<std::filesystem::path> shots;
    std::vector<double> cpuMs, gpuMs;          // after the first frames (shader compiles, first uploads)
    std::vector<double> frameMs;               // wall clock time between two rendered frames (what the player sees as hitches)
    uint64_t lastFrameNs = 0;
    std::vector<double> gameMs;                // game thread time per frame: script tick plus building the command list
    nlohmann::json change;
    std::string changeError;
    std::ofstream stateLog;
    std::vector<std::pair<uint64_t, double>> packetGpuMs;
    std::vector<std::pair<uint64_t, double>> simulationMs;
    const bool traceTimes = !options.stateLogFile.empty();
    if (traceTimes) {
        std::error_code stateEc;
        std::filesystem::create_directories(options.stateLogFile.parent_path(), stateEc);
        stateLog.open(options.stateLogFile, std::ios::trunc);
    }
    std::vector<double> cpuAll, gpuAll;        // every frame, the fallback of very short runs
    constexpr uint64_t kWarmupFrames = 8;
    // Timer queries arrive several frames late. Attribute each measurement to
    // its original submission, including the final slots after the queue drains.
    uint64_t warmupEnd = 0;
    auto addGpuSample = [&](const FrameStats& stats) {
        gpuAll.push_back(stats.gpuMs);
        if (stats.gpuFrame > warmupEnd)
            gpuMs.push_back(stats.gpuMs);
        if (traceTimes)
            packetGpuMs.emplace_back(stats.gpuFrame, stats.gpuMs);
    };
    std::mutex statsMutex;
    uint64_t framesRendered = 0;
    double firstFrameMs = 0.0;
    // Published only after render() succeeds. No readback, GPU wait or pixel heuristic.
    const bool hasSwapChain = swapChain != nullptr;
    const bool showsHdr = hasSwapChain && swapChain->hdr();
    struct Milestone {
        uint64_t frame = 0;
        double elapsedMs = 0;
    };
    Milestone firstBlit, firstSwapChainBlit;
    // Only shots= packets with completed SDR readback. Count images, not commands or extra HDR files.
    struct CaptureStats {
        uint64_t count = 0, sdr = 0, hdrOnly = 0, rejected = 0;
        uint64_t firstSdr = 0, firstWithoutSdr = 0, firstShifted = 0, shiftedTo = 0;
        size_t peakPending = 0;
        uint64_t workerNs = 0, waitNs = 0;
        uint64_t deferred = 0, overlapped = 0, fenceNs = 0, copyNs = 0;
        PngTiming png;
    } captured;
    struct NativeSummary {
        uint64_t requested = 0, missing = 0, invalid = 0, unknown = 0, ok = 0, failed = 0;
        uint64_t firstFrame = 0, lastFrame = 0, firstFailure = 0;
        uint64_t unsupported = 0, notSampled = 0;
        std::string error;
    };
    std::map<std::string, NativeSummary> nativeSummary;
    uint64_t omittedNativeRequests = 0;
    gpu::Gpu::FrameActivity lastActivity{};
    uint32_t lastWidth = 0, lastHeight = 0;
    uint64_t lastPacket = 0, blitFrames = 0, workWithoutBlit = 0, rejectedBlits = 0;
    double lastGpuMs = 0.0, lastRenderCpuMs = 0.0, lastScriptMs = 0.0;
    // Frame rate bookkeeping after warm-up: rendered frames, frames the display showed (frame generation), and the wall time between.
    uint64_t rateStartNs = 0, rateLastNs = 0, rateFrames = 0, rateShown = 0;
    uint32_t presentFirst = 0, presentLast = 0;   // DXGI present statistics at the start and end of the measured interval

    // The CLI batch owns one sheet. Its last ordered callback hands the complete grid to the game thread.
    // Private pipe inherited only by the offline recorder. The writer is ordered by readback,
    // and the kernel bounds queued bytes when the encoder falls behind.
    const char* videoHandle = std::getenv("NOVA_VIDEO_PIPE");
    HANDLE videoPipe = videoHandle ? reinterpret_cast<HANDLE>(std::strtoull(videoHandle, nullptr, 10)) : nullptr;
    if (videoHandle &&
        (!videoPipe || GetFileType(videoPipe) != FILE_TYPE_PIPE || !options.hasShots || !options.headless ||
         ctlServer || hdr || options.autoshot || options.shotsDir.empty() || options.shareShots))
        fatal(err::IO_1, "app", "stream recording requires a valid pipe and an offline SDR batch");
    const bool batch = options.hasShots && options.headless && !ctlServer && !hdr && !options.autoshot &&
                       (videoPipe || options.shotsEvery == 1) && !options.shotsDir.empty();
    auto sharedPngs = batch && options.shareShots ? std::make_unique<PngStore>() : nullptr;
    const uint64_t batchCount = batch ? captures.front()->count : 0;
    const uint64_t sheetCount = videoPipe ? std::min<uint64_t>(batchCount, 64) : batchCount;
    uint64_t readbacks = 0, thumbnails = 0;
    ContactSheet batchSheet(sheetCount);
    Result<void> sheetStatus;
    auto frameLabel = [](uint64_t frame) { return std::format("F{}", frame); };
    std::thread renderThread([&] {
        // Only offline SDR batches defer encoding. Keep GPU mappings, callbacks and statistics on their owner threads.
        struct PngResult {
            PngTiming png;
            uint64_t totalNs;
            Image pixels;
        };
        struct ShotWrite {
            ShotResult result;
            uint64_t requested, simulated;
            bool sdr, hdr, rejected;
            std::future<Result<PngResult>> write;
            uint64_t fenceNs = 0, copyNs = 0;
            bool laterSubmission = false;
        };
        std::deque<ShotWrite> pending;
        Image image;  // Reuse the last completed worker buffer within the same queue budget.
        auto publish = [&](ShotWrite& shot) {
            const auto start = nowNs();
            PngResult worker{};
            uint64_t waitNs = 0;
            if (shot.write.valid()) {
                auto written = shot.write.get();
                waitNs = nowNs() - start;
                if (written) {
                    worker = written.takeValue();
                    image = std::move(worker.pixels);
                    log::info("gpu", "screenshot written: {}", shot.result.files.front().string());
                } else {
                    shot.result.error = written.error().message;
                    shot.result.files.clear();
                    log::error(err::IO_1, "app", "{}", shot.result.error);
                }
            }
            std::lock_guard lock(statsMutex);
            if (shot.requested && !shot.result.files.empty() && batch && !videoPipe) {
                ++captured.deferred;
                if (shot.laterSubmission)
                    ++captured.overlapped;
                captured.fenceNs += shot.fenceNs;
                captured.copyNs += shot.copyNs;
                captured.png.encodeNs += worker.png.encodeNs;
                captured.png.writeNs += worker.png.writeNs;
                captured.png.shared += worker.png.shared;
                captured.png.sharedBytes += worker.png.sharedBytes;
                captured.png.skipped += worker.png.skipped;
            }
            captured.workerNs += worker.totalNs;
            captured.waitNs += waitNs;
            captured.peakPending = std::max(captured.peakPending, pending.size());
            if (shot.requested && shot.result.error.empty() && (videoPipe || !shot.result.files.empty())) {
                ++captured.count;
                if (shot.sdr) {
                    ++captured.sdr;
                    if (!captured.firstSdr)
                        captured.firstSdr = shot.simulated;
                } else {
                    if (shot.hdr)
                        ++captured.hdrOnly;
                    if (!captured.firstWithoutSdr)
                        captured.firstWithoutSdr = shot.simulated;
                }
                if (shot.rejected)
                    ++captured.rejected;
                if (shot.simulated != shot.requested && !captured.firstShifted) {
                    captured.firstShifted = shot.requested;
                    captured.shiftedTo = shot.simulated;
                }
            }
            shots.insert(shots.end(), shot.result.files.begin(), shot.result.files.end());
            completedShots.push_back(std::move(shot.result));
        };
        auto drainTo = [&](size_t keep) {
            while (pending.size() > keep) {
                publish(pending.front());
                pending.pop_front();
            }
        };
        const size_t workers = std::clamp<size_t>(std::thread::hardware_concurrency(), 1, 8);
        struct PendingReadback {
            FrameRenderer::Readback ticket;
            ShotWrite shot;
            std::filesystem::path path;
            size_t limit;
        };
        std::optional<PendingReadback> previous;
        auto finishReadback = [&](bool laterSubmission) {
            if (!previous)
                return;
            auto& [ticket, shot, path, limit] = *previous;
            drainTo(limit - 1);
            if (auto r = renderer->finish(ticket, image, shot.fenceNs, shot.copyNs); !r)
                fatal(*r.error().code, "gpu", r.error().message);
            // Keep first, last and evenly spaced thumbnails. A long video must not require a video-length grid.
            if (sheetStatus &&
                (!videoPipe || sheetCount <= 1 || readbacks == thumbnails * (batchCount - 1) / (sheetCount - 1))) {
                sheetStatus = batchSheet.append(image, frameLabel(shot.requested));
                ++thumbnails;
            }
            ++readbacks;
            if (videoPipe) {
                auto send = [&](const void* data, size_t bytes) {
                    DWORD sent = 0;
                    if (bytes > MAXDWORD || !WriteFile(videoPipe, data, static_cast<DWORD>(bytes), &sent, nullptr) ||
                        sent != bytes)
                        fatal(err::IO_1, "app", "video encoder stopped during RGBA transfer");
                };
                const uint32_t size[] = {image.width, image.height};
                send(size, sizeof(size));
                send(image.rgba.data(), image.rgba.size());
                if (shot.requested == 1 || shot.requested % 60 <= options.shotsEvery)
                    log::info("app", "video frame {}", shot.requested);
                publish(shot);
                previous.reset();
                return;
            }
            std::error_code ec;
            shot.result.files.push_back(std::filesystem::absolute(path, ec));
            shot.laterSubmission = laterSubmission;
            shot.write = std::async(
                std::launch::async,
                [file = path, pixels = std::move(image), store = sharedPngs.get()]() mutable -> Result<PngResult> {
                    PngTiming timing;
                    const auto start = nowNs();
                    auto written = writePng(file, pixels.width, pixels.height, pixels.rgba.data(), pixels.width * 4,
                                            &timing, store);
                    if (!written)
                        return written.error();
                    return PngResult{timing, nowNs() - start, std::move(pixels)};
                });
            pending.push_back(std::move(shot));
            previous.reset();
        };
        FramePacket packet;
        while (queue.pop(packet)) {
            FrameStats stats;
            std::vector<std::filesystem::path> frameShots;
            if (options.inject == "device-removed" && packet.frame == 3) {
                // Done on the render thread: removing the device while another thread records commands is a data race.
                log::info("inject", "removing the D3D12 device before frame {}", packet.frame);
                device->removeDeviceForTest();
            }
            {
                // NVRHI dereferences null command lists once the device is gone, so poll before recording each frame.
                std::filesystem::path report;
                if (device->checkDeviceRemoved(&report)) {
                    fatal(err::GPU_3, "gpu", std::format("the GPU device was removed before frame {}; DRED report: {}",
                                                         packet.frame, report.string()));
                }
            }
            const bool defer = batch && packet.requestedCaptureFrame;
            if (packet.screenshot && !defer) {
                finishReadback(false);
                drainTo(0);
            }
            FrameRenderer::Readback ticket;
            auto r = renderer->render(packet, &stats, &frameShots, defer ? &ticket : nullptr);
            upscaling->checkPresentedFrame();
            std::string shotError;
            if (!r) {
                std::filesystem::path report;
                if (r.error().code == &err::GPU_3 || device->checkDeviceRemoved(&report)) {
                    device->checkDeviceRemoved(&report);
                    fatal(err::GPU_3, "gpu", std::format("the GPU device was removed during frame {}; DRED report: {}",
                                                         packet.frame, report.string()));
                }
                if (!packet.screenshot || r.error().code != &err::IO_1)
                    fatal(*r.error().code, "gpu", r.error().message);
                shotError = r.error().message;
                log::error(err::IO_1, "app", "{}", shotError);
            }
            finishReadback(r.ok());
            if (packet.screenshot) {
                ShotWrite shot{{packet.shotTag, std::move(frameShots), std::move(shotError)},
                               packet.requestedCaptureFrame,
                               packet.capturedSimFrame,
                               stats.activity.sdrBlits != 0,
                               stats.activity.hdrBlits != 0,
                               stats.activity.rejectedBlits != 0,
                               {}};
                if (defer && r) {
                    const size_t bytes = std::max<size_t>(1, stats.targetWidth * 4ull * stats.targetHeight);
                    const size_t limit = std::clamp<size_t>((64ull << 20) / bytes, 1, workers);
                    auto path = packet.screenshotBase;
                    path += ".png";
                    previous.emplace(PendingReadback{std::move(ticket), std::move(shot), std::move(path), limit});
                } else {
                    drainTo(0);
                    publish(shot);
                }
            }
            std::lock_guard lock(statsMutex);
            if (packet.hold)
                continue;
            ++framesRendered;
            if (framesRendered <= kWarmupFrames)
                warmupEnd = packet.frame;
            lastActivity = std::move(stats.activity);
            for (const auto& native : lastActivity.native) {
                // A project may generate a different name for every request.
                if (nativeSummary.size() >= 32 && !nativeSummary.contains(native.name)) {
                    ++omittedNativeRequests;
                    continue;
                }
                auto& summary = nativeSummary[native.name];
                ++summary.requested;
                summary.unsupported += native.unsupported;
                summary.notSampled += native.notSampled;
                using State = gpu::Gpu::NativeActivity::State;
                switch (native.state) {
                    case State::MissingHandler:
                        ++summary.missing;
                        break;
                    case State::MissingTexture:
                        ++summary.invalid;
                        break;
                    case State::Unknown:
                        ++summary.unknown;
                        break;
                    case State::ReturnedOk:
                        ++summary.ok;
                        break;
                    case State::Failed:
                        ++summary.failed;
                        break;
                }
                if (!summary.firstFrame)
                    summary.firstFrame = packet.frame;
                if (!summary.firstFailure && (native.state == State::Failed || native.state == State::MissingHandler ||
                                              native.state == State::MissingTexture)) {
                    summary.firstFailure = packet.frame;
                    summary.error = native.error;
                }
                summary.lastFrame = packet.frame;
            }
            lastPacket = packet.frame;
            lastWidth = stats.targetWidth;
            lastHeight = stats.targetHeight;
            rejectedBlits += lastActivity.rejectedBlits;
            if (lastActivity.sdrBlits || lastActivity.hdrBlits) {
                ++blitFrames;
                const bool copied = hasSwapChain && (showsHdr ? lastActivity.hdrBlits : lastActivity.sdrBlits);
                if (!firstBlit.frame || (copied && !firstSwapChainBlit.frame)) {
                    const Milestone milestone{packet.frame, millisecondsSinceStart()};
                    if (!firstBlit.frame)
                        firstBlit = milestone;
                    if (copied)
                        firstSwapChainBlit = milestone;
                }
            } else if (lastActivity.draws || lastActivity.dispatches || lastActivity.textureClears ||
                       lastActivity.nativeCalls) {
                ++workWithoutBlit;
            }
            if (framesRendered == 1) {
                device->waitIdle();
                firstFrameMs = millisecondsSinceStart();
                log::info("app", "first frame rendered {:.0f} ms after process start", firstFrameMs);
            }
            cpuAll.push_back(stats.cpuMs);
            if (framesRendered > kWarmupFrames)
                cpuMs.push_back(stats.cpuMs);
            lastRenderCpuMs = stats.cpuMs;
            if (framesRendered > kWarmupFrames) {
                const uint64_t now = nowNs();
                if (lastFrameNs != 0)
                    frameMs.push_back(static_cast<double>(now - lastFrameNs) / 1e6);
                lastFrameNs = now;
                if (rateStartNs == 0)
                    rateStartNs = now;
                rateLastNs = now;
                ++rateFrames;
                rateShown += stats.framesShown;
                if (stats.presentCount != 0) {
                    if (rateFrames == 1)
                        presentFirst = stats.presentCount;
                    presentLast = stats.presentCount;
                }
            }
            if (stats.gpuMs >= 0) {
                addGpuSample(stats);
                lastGpuMs = stats.gpuMs;
            }
        }
        finishReadback(false);
        drainTo(0);
    });

    uint64_t lastFrame = options.frames ? options.frames : options.autoshot;
    if (lastFrame == 0 && activeReplay) lastFrame = std::max<uint64_t>(1, activeReplay->lastFrame());
    if (lastFrame == 0 && options.hasShots) lastFrame = std::max<uint64_t>(1, options.shotsEnd);
    uint64_t simFrame = 0;
    bool autoshotTaken = false;
    uint64_t loopFrame = 0;
    bool windowClosed = false;
    bool quitRequested = false;
    uint64_t lastTickNs = 0;
    auto nextFrameAt = std::chrono::steady_clock::now();

    auto scriptCtl = [&](const std::string& method, const std::string& params) -> Result<std::string> {
        if (!scriptHost) return makeError(err::CTL_1, "this project has no script, so '" + method + "' is not available");
        // A script need not install nova/debug. Missing optional hooks are not JavaScript exceptions.
        std::string source = "typeof globalThis.__nova?.ctl === 'function' ? JSON.stringify(globalThis.__nova.ctl(" +
                             nlohmann::json(method).dump() + "," + params + ")) : ''";
        auto r = scriptHost->eval(source, "ctl");
        if (!r) return r.error();
        std::string text = r.takeValue();
        if (text.empty()) return makeError(err::CTL_1, "script controls are not installed for '" + method + "' (import nova/debug or nova/app)");
        return text == "undefined" ? std::string("null") : text;
    };

    auto timeJson = [&] {
        return std::format("{{\"frame\":{},\"paused\":{},\"scale\":{},\"deterministic\":{}}}", simFrame,
                           timeState.paused ? "true" : "false", timeState.scale, deterministic ? "true" : "false");
    };

    auto displayRatesJson = [&](bool sources = false) -> nlohmann::json {
        double renderFps = 0, displayFps = 0;
        {
            std::lock_guard lock(statsMutex);
            if (rateFrames > 1 && rateLastNs > rateStartNs) {
                const double seconds = static_cast<double>(rateLastNs - rateStartNs) / 1.0e9;
                renderFps = static_cast<double>(rateFrames - 1) / seconds;
                displayFps = renderFps * static_cast<double>(rateShown) / static_cast<double>(rateFrames);
            }
        }
        nlohmann::json j = {{"render_fps", renderFps}, {"display_fps", displayFps}, {"upscaler", upscaling->effective()}};
        j["upscaler_scope"] = "configuration-only";
        {
            std::lock_guard lock(statsMutex);
            auto describeMilestone = [](const Milestone& point) -> nlohmann::json {
                if (!point.frame)
                    return nullptr;
                return {{"frame", point.frame}, {"elapsed_ms", point.elapsedMs}};
            };
            const auto& activity = lastActivity;
            j["output"] = {{"scope", "successful-render-packets-not-display-confirmation"},
                           {"swapchain", hasSwapChain ? (showsHdr ? "hdr" : "sdr") : "none"},
                           {"engine_clear_frames", framesRendered},
                           {"blit_frames", blitFrames},
                           {"work_without_blit_frames", workWithoutBlit},
                           {"rejected_blits", rejectedBlits},
                           {"first_blit", describeMilestone(firstBlit)},
                           {"first_swapchain_blit", describeMilestone(firstSwapChainBlit)},
                           {"last", nullptr}};
            if (options.hasShots) {
                auto frameOrNull = [](uint64_t n) -> nlohmann::json {
                    if (!n)
                        return nullptr;
                    return n;
                };
                j["output"]["capture"] = {{"scope", videoPipe ? "video-sdr-rgba-pipe" : "shots-sdr-png-readbacks"},
                                          {"frames", captured.count},
                                          {"peak_pending_png", captured.peakPending},
                                          {"png_worker_sum_ms", static_cast<double>(captured.workerNs) / 1e6},
                                          {"png_wait_ms", static_cast<double>(captured.waitNs) / 1e6},
                                          {"sdr_blit_frames", captured.sdr},
                                          {"hdr_only_frames", captured.hdrOnly},
                                          {"no_blit_frames", captured.count - captured.sdr - captured.hdrOnly},
                                          {"rejected_blit_frames", captured.rejected},
                                          {"first_sdr_blit", frameOrNull(captured.firstSdr)},
                                          {"first_without_sdr_blit", frameOrNull(captured.firstWithoutSdr)},
                                          {"first_shifted_request", frameOrNull(captured.firstShifted)},
                                          {"shifted_to", frameOrNull(captured.shiftedTo)}};
                if (videoPipe)
                    j["output"]["capture"]["contact_samples_planned"] = sheetCount;
                if (options.shareShots) {
                    j["output"]["capture"]["storage"] = {{"active", batch},
                                                         {"shared_frames", captured.png.shared},
                                                         {"shared_png_bytes", captured.png.sharedBytes},
                                                         {"sharing_skipped", captured.png.skipped}};
                }
                if (captured.deferred) {
                    j["output"]["capture"]["deferred_png"] = {
                        {"scope", "successful-offline-sdr-frames-worker-times-overlap"},
                        {"frames", captured.deferred},
                        {"read_after_later_submit", captured.overlapped},
                        {"gpu_fence_wait_ms", static_cast<double>(captured.fenceNs) / 1e6},
                        {"map_copy_unmap_ms", static_cast<double>(captured.copyNs) / 1e6},
                        {"encode_sum_ms", static_cast<double>(captured.png.encodeNs) / 1e6},
                        {"file_open_write_close_sum_ms", static_cast<double>(captured.png.writeNs) / 1e6}};
                }
            }
            if (!nativeSummary.empty()) {
                auto& native = j["output"]["native"];
                native = nlohmann::json::array();
                const auto samples = gpuLayer->nativeSamples();
                for (const auto& [name, summary] : nativeSummary) {
                    auto& row = native.emplace_back();
                    row["name"] = name;
                    row["requested"] = summary.requested;
                    row["handled"] = summary.ok + summary.failed + summary.unknown;
                    row["missing_handler"] = summary.missing;
                    row["missing_texture"] = summary.invalid;
                    row["returned_ok"] = summary.ok;
                    row["failed"] = summary.failed;
                    row["unknown"] = summary.unknown;
                    row["first_frame"] = summary.firstFrame;
                    row["last_frame"] = summary.lastFrame;
                    if (summary.firstFailure) {
                        row["first_failure_frame"] = summary.firstFailure;
                        row["error"] = summary.error;
                    }
                    auto evidence = nlohmann::json::array();
                    for (const auto& sample : samples) {
                        if (sample.name != name)
                            continue;
                        evidence.push_back({{"frame", sample.frame},
                                            {"call_index", sample.callIndex},
                                            {"slot", sample.slot},
                                            {"texture", std::to_string(sample.texture)},
                                            {"format", sample.format},
                                            {"state", sample.state}});
                    }
                    if (!evidence.empty() || summary.unsupported || summary.notSampled)
                        row["content"] = {{"samples", std::move(evidence)},
                                          {"unsupported", summary.unsupported},
                                          {"not_sampled", summary.notSampled}};
                }
                if (omittedNativeRequests)
                    j["output"]["omitted_native_requests"] = omittedNativeRequests;
            }
            if (lastPacket) {
                j["output"]["last"] = {{"frame", lastPacket},
                                       {"target_px", {lastWidth, lastHeight}},
                                       {"draws", activity.draws},
                                       {"dispatches", activity.dispatches},
                                       {"texture_clears", activity.textureClears},
                                       {"native_calls", activity.nativeCalls},
                                       {"sdr_blits", activity.sdrBlits},
                                       {"hdr_blits", activity.hdrBlits},
                                       {"rejected_blits", activity.rejectedBlits}};
            }
        }
        if (gpuLayer) {
            const auto stats = gpuLayer->presentation();
            auto describe = [sources](const gpu::Gpu::Presentation::Blit& b, bool hdr) -> nlohmann::json {
                if (!b.count)
                    return nullptr;
                auto steps = nlohmann::json::array();
                for (const auto& step : b.producers) {
                    nlohmann::json item = {{"texture", std::to_string(step.texture)}, {"op", step.operation}};
                    if (step.commandIndex != SIZE_MAX) {
                        item["write_frame"] = step.writeFrame;
                        item["command_index"] = step.commandIndex;
#if !defined(NOVA_CONFIG_PROFILE) && !defined(NOVA_CONFIG_SHIPPING)
                        if (sources || steps.empty())
                            item["pixel_arg"] = std::format("pixel={}:{}:{}:{}:X:Y", step.writeFrame, step.commandIndex,
                                                            step.texture, step.mip);
#endif
                    }
                    if (step.estimatedBlitMip)
                        item["estimated_blit_mip"] = step.mip;
                    if (step.mip)
                        item["mip"] = step.mip;
                    if (step.region[2])
                        item["destination_xywh"] = step.region;
                    if (step.program < b.programs.size()) {
                        const auto& program = *b.programs[step.program].program;
                        item["shader"] = program.shader;
                        if (!program.entry.empty())
                            item["entry"] = program.entry;
                        if (sources)
                            item["program"] = step.program;
                    }
                    if (!step.entry.empty())
                        item["entry"] = step.entry;
                    if (!step.inputs.empty())
                        item["inputs"] = step.inputs;
                    if (step.depthInput != SIZE_MAX)
                        item["depth_test_input"] = step.depthInput;
                    if (!step.blendInputs.empty())
                        item["blend_inputs"] = step.blendInputs;
                    steps.push_back(std::move(item));
                }
                nlohmann::json report = {
                    {"source_id", std::to_string(b.source)},
                    {"source_name", b.sourceName},
                    {"trace_scope",
                     "Last recorded writes across packets, layer 0, zero-based command_index. Estimated blit mips. "
                     "Shader reads mip 0 only. No pixel coverage."},
                    {"trace_truncated", b.truncated},
                    {"trace", std::move(steps)},
                    {"blits", b.count},
                    {"last_frame", b.frame},
                    {"source_px", {b.width, b.height}},
                    {"target_px", {b.targetWidth, b.targetHeight}},
                    {"scaled", b.width != b.targetWidth || b.height != b.targetHeight},
                    {"aspect_changed", uint64_t(b.width) * b.targetHeight != uint64_t(b.height) * b.targetWidth}};
                report["reconstruction"] = {{"blit_aa", false},
                                            {"upstream", "inspect trace or project shader"},
                                            {"custom_args", {"api", "RenderSurface"}}};
                if (report["aspect_changed"] == true)
                    report["stretch"] = "Blit changes aspect. Follow display dimensions or use RenderSurface.present.";
                if (sources) {
                    report["trace_limits"] = {{"steps", gpu::Gpu::Presentation::maxTraceSteps},
                                              {"recent_writes", gpu::Gpu::Presentation::retainedWrites}};
                    auto programs = nlohmann::json::array();
                    for (const auto& use : b.programs) {
                        const auto& p = *use.program;
                        programs.push_back(
                            {{"pipeline", std::to_string(use.pipeline)},
                             {"version", p.version},
                             {"shader", p.shader},
                             {"entry", p.entry},
                             {"defines", p.defines},
                             {"commands", use.commands},
                             {"sources", p.sources.empty() ? nlohmann::json(nullptr) : nlohmann::json(p.sources)}});
                    }
                    report["program_scope"] =
                        "commands count this packet before blit. Retained writers may have zero commands.";
                    report["programs"] = std::move(programs);
                }
                if (b.width > b.targetWidth || b.height > b.targetHeight) {
                    report["minification"] = "linear-sampler";
                    if (!hdr && b.width >= b.targetWidth && b.height >= b.targetHeight &&
                        b.width <= b.targetWidth * 16 && b.height <= b.targetHeight * 16)
                        report["if_opaque_srgb_rgba8_args"] = {"api", "AreaDownsample.presentSrgb"};
                }
                return report;
            };
            j["present"] = {{"stage", "linear-blit"},
                            {"sdr", describe(stats.sdr, false)},
                            {"hdr", describe(stats.hdr, true)},
                            {"skipped_no_target", stats.skippedNoTarget}};
        }
        {
            std::lock_guard lock(statsMutex);
            if (presentLast > presentFirst && rateLastNs > rateStartNs) {
                // The OS's own count of presented frames: independent of what Streamline reports.
                j["os_present_fps"] = static_cast<double>(presentLast - presentFirst) / (static_cast<double>(rateLastNs - rateStartNs) / 1.0e9);
            }
        }
        j["requested"] = {{"mode", options.headless ? "headless" : windowModeName(options.window)},
                          {"size_px", {options.width, options.height}}};
        if (window) {
            const auto state = window->state();
            j["window"] = {{"width", state.width},
                           {"height", state.height},
                           {"fullscreen", state.fullscreen},
                           {"desktopWidth", state.desktopWidth},
                           {"desktopHeight", state.desktopHeight},
                           {"pending", state.pending},
                           {"error", state.error}};
        }
        if (render::Streamline* sl = upscaling->streamline()) {
            const render::LatencyReport lat = sl->latency();
            j["frame_generation"] = sl->frameGeneration();
            j["reflex"] = sl->reflex();
            if (lat.valid)
                j["latency_ms"] = {{"sim_to_gpu_end", lat.simToGpuEndMs},
                                   {"render_submit", lat.renderSubmitMs},
                                   {"gpu_frame", lat.gpuFrameMs}};
        }
        return j;
    };

    // Selection is not proof of execution: a clear-only project may have no script host.
    auto scriptJson = [&]() -> nlohmann::json {
        nlohmann::json script = {{"entry", options.packaged ? "main.js" : options.entry},
                                 {"entry_source", options.packaged ? "archive" : options.entrySource},
                                 {"loads", scriptHost ? scriptHost->loadCount() : 0},
                                 {"faulted", scriptHost && scriptHost->faulted()}};
        if (!options.packaged && options.entrySource == "override")
            script["configured_entry"] = options.configuredEntry;
        if (scriptHost) {
            if (auto loaded = scriptHost->loadedScriptsJson(); !loaded.empty())
                script["loaded"] = nlohmann::json::parse(loaded);
            if (auto reload = scriptHost->reloadJson(); !reload.empty())
                script["reload"] = nlohmann::json::parse(reload);
        }
        return script;
    };
    auto perfJson = [&](bool sources = false) {
        double renderCpu, gpuTotal, scriptMs;
        {
            std::lock_guard lock(statsMutex);
            renderCpu = lastRenderCpuMs;
            gpuTotal = lastGpuMs;
            scriptMs = lastScriptMs;
        }
        nlohmann::json passes = nlohmann::json::array();
        double sum = 0;
        gpu::FrameTimings timings;
        const bool passesAvailable = gpuLayer && gpuLayer->latestFrameTimings(timings);
        if (passesAvailable) {
            // Pass times and frame time of the same frame, so they can be compared.
            gpuTotal = timings.totalMs;
            for (const auto& p : timings.passes) {
                passes.push_back({{"name", p.name}, {"gpu_ms", p.ms}, {"timing_key", p.timingKey}});
                sum += p.ms;
            }
        }
        PROCESS_MEMORY_COUNTERS pmc{};
        pmc.cb = sizeof(pmc);
        GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof(pmc));
        nlohmann::json j = {
            {"frame", simFrame},
            {"cpu_ms", {{"script", scriptMs}, {"render_thread", renderCpu}}},
            {"gpu_ms", gpuTotal},
            {"passes", passes},
            {"passes_available", passesAvailable},
            {"passes_frame", passesAvailable ? nlohmann::json(timings.frame) : nlohmann::json(nullptr)},
            {"passes_gpu_ms_sum", passesAvailable ? nlohmann::json(sum) : nlohmann::json(nullptr)},
            {"display", displayRatesJson(sources)},
            {"script", scriptJson()},
            {"input", inputReport()},
            {"vram_mb", device->videoMemoryUsageMB()},
            {"memory_mb", static_cast<double>(pmc.WorkingSetSize) / (1024.0 * 1024.0)},
            {"gpu_objects", gpuLayer ? gpuLayer->debugInventory().size() : 0},
        };
        return j.dump();
    };

    auto logTail = [&](size_t n, const std::string& minLevel) {
        static const char* order[] = {"trace", "debug", "info", "warn", "error", "fatal"};
        size_t minIndex = 0;
        for (size_t i = 0; i < 6; ++i) if (minLevel == order[i]) minIndex = i;
        std::ifstream in(log::runLogPath(), std::ios::binary);
        std::deque<std::string> lines;
        std::string line;
        while (std::getline(in, line)) {
            if (line.empty()) continue;
            nlohmann::json rec = nlohmann::json::parse(line, nullptr, false);
            if (rec.is_discarded()) continue;
            std::string lvl = rec.value("lvl", "info");
            size_t idx = 0;
            for (size_t i = 0; i < 6; ++i) if (lvl == order[i]) idx = i;
            if (idx < minIndex) continue;
            lines.push_back(line);
            if (lines.size() > n) lines.pop_front();
        }
        std::string out = "[";
        for (size_t i = 0; i < lines.size(); ++i) out += (i ? "," : "") + lines[i];
        return out + "]";
    };

    auto requestShot = [&](FramePacket& packet, const std::filesystem::path& base, ShotCallback cb) {
        packet.screenshot = true;
        packet.screenshotBase = base;
        packet.shotTag = nextShotTag++;
        shotCallbacks[packet.shotTag] = std::move(cb);
    };
    // Screenshot requests that arrive while handling ctl requests: attached to the next packet.
    struct PendingShot { std::filesystem::path base; ShotCallback cb; };
    std::vector<PendingShot> pendingShots;

    // Handles one control request on the game thread. Replies now, or later through the waiter lists above.
    auto handleCtl = [&](ctl::Request req) {
        const std::string& m = req.method;
        auto params = nlohmann::json::parse(req.paramsJson, nullptr, false);
        if (params.is_discarded() || params.is_null()) params = nlohmann::json::object();
        auto bad = [&](const std::string& message) { req.fail(-32602, message, err::CTL_1.str()); };
        const auto& methods = controlMethods();
        if (!methods.contains(m)) {
            req.fail(-32601, "unknown method '" + m + "'; see `nova ctl list`", err::CTL_1.str());
            return;
        }
        const auto& method = methods.at(m);
        if (params.size() < method.value("minFields", size_t{0}))
            return bad(method.at("description").get<std::string>());
        if (auto error = validateFields(method.at("fields"), params); !error.empty())
            return bad(m + ": " + error);
        if (ctlReadOnly && !method.at("readOnly").get<bool>()) {
            req.fail(-32000, "this build is read-only for ctl (Profile configuration); '" + m + "' needs a Dev or Debug build", err::CTL_1.str());
            return;
        }
        if (m == "quit") {
            quitRequested = true;
            req.respond("{\"ok\":true}");
        } else if (m == "window.resize") {
            if (!window ||
                !window->requestSize(params.at("width").get<uint32_t>(), params.at("height").get<uint32_t>()))
                return bad(
                    "window.resize requires a windowed client with no pending change; check perf.get display.window");
            req.respond(R"({"accepted":true,"observe":"perf.get display.window"})");
        } else if (m == "time.pause") {
            timeState.paused = true;
            req.respond(timeJson());
        } else if (m == "time.resume") {
            timeState.paused = false;
            timeState.stepRemaining = 0;
            lastTickNs = 0;
            req.respond(timeJson());
        } else if (m == "time.get") {
            req.respond(timeJson());
        } else if (m == "time.scale") {
            timeState.scale = params["value"].get<double>();
            req.respond(timeJson());
        } else if (m == "time.step") {
            const auto n = params.at("frames").get<uint64_t>();
            timeState.paused = true;
            timeState.stepRemaining += n;
            stepWaits.push_back({simFrame + timeState.stepRemaining, std::move(req)});
        } else if (m == "screenshot") {
            std::filesystem::path base = params.contains("path") && params["path"].is_string()
                                             ? std::filesystem::path(params["path"].get<std::string>())
                                             : options.novaDir() / "shots" / std::format("ctl-{:04d}", nextShotTag);
            if (base.extension() == ".png") base.replace_extension();
            if (base.is_relative()) base = std::filesystem::absolute(options.project / base, ec).lexically_normal();
            auto holder = std::make_shared<ctl::Request>(std::move(req));
            pendingShots.push_back(
                {base, {[holder](const std::string& error, const std::vector<std::filesystem::path>& files) {
                     if (!error.empty()) {
                         holder->fail(-32000, error, err::IO_1.str());
                         return;
                     }
                     if (files.empty()) {
                         holder->fail(-32000, "the engine exited before the screenshot was taken", err::CTL_1.str());
                         return;
                     }
                     nlohmann::json out = {{"path", files[0].string()}};
                     if (files.size() > 1)
                         out[files[1].extension() == ".exr" ? "exr" : "hdr"] = files[1].string();
                     holder->respond(out.dump());
                 }}});
        } else if (m == "capture") {
            const auto frames = params["frames"].get<uint64_t>();
            const uint64_t every = params.at("every").get<uint64_t>();
            if (frames == 0 || every == 0 || frames - 1 > (UINT64_MAX - simFrame - 1) / every)
                return bad("capture needs positive frames and every within the simulation frame range");
            if (timeState.paused && timeState.stepRemaining == 0)
                return bad("capture needs advancing frames; resume or use screenshot while paused");
            std::filesystem::path sheet = params.contains("path") && params["path"].is_string()
                                              ? std::filesystem::path(params["path"].get<std::string>())
                                              : options.novaDir() / "shots" / std::format("contact-{:04d}.png", nextShotTag);
            if (sheet.is_relative()) sheet = std::filesystem::absolute(options.project / sheet, ec).lexically_normal();
            addCapture(simFrame + 1, frames, every, sheet, std::move(req));
        } else if (m == "input.send") {
            auto events = input::parseEvents(params.contains("events") ? params["events"].dump() : "null");
            if (!events) return bad(events.error().message);
            for (auto& e : events.value()) injectedInput.push_back(e);
            injectedQueued += events.value().size();
            req.respond(std::format("{{\"queued\":{}}}", events.value().size()));
        } else if (m == "input.replay") {
            if (!params.contains("file") || !params["file"].is_string()) return bad("input.replay needs {\"file\": path}");
            std::filesystem::path file = params["file"].get<std::string>();
            if (file.is_relative()) file = std::filesystem::absolute(options.project / file, ec);
            auto loaded = loadReplayAny(file);
            if (!loaded) return bad(loaded.error().message);
            if (activeReplay)
                return bad("a replay is already active; see perf.get input.replay_last_frame");
            interactiveReplay = true;
            replay = loaded.takeValue();
            activeReplay = &replay;
            replayEventIndex = replayCheckIndex = 0;
            replayBase = simFrame;
            replayEventsPlanned += replay.events.size();
            replayChecksPlanned += replay.checks.size();
            req.respond(std::format("{{\"events\":{},\"checks\":{},\"last_frame\":{}}}", replay.events.size(), replay.checks.size(),
                                    replay.lastFrame() + replayBase));
        } else if (m == "perf.get") {
            req.respond(perfJson(params.at("sources").get<bool>()));
        } else if (m == "log.tail") {
            req.respond(logTail(params.at("n").get<size_t>(), params.at("level").get<std::string>()));
        } else if (m == "reload") {
            std::string what = params.at("what").get<std::string>();
            nlohmann::json out = {{"queued", nlohmann::json::array()},
                                  {"reloaded", nlohmann::json::array()},
                                  {"skipped", nlohmann::json::array()}};
            // Assets are reloaded in place by the script runtime (engine/assets/hot.ts); the file watcher does the same for every changed file by itself.
            if (what == "ts" || what == "all") {
                if (scriptHost) {
                    out["ts_attempt"] = scriptHost->requestReload();
                    out["queued"].push_back("ts");
                    out["observe"] = "perf.get script.reload after a simulation tick; loaded does not confirm a frame";
                } else
                    out["skipped"].push_back("ts");
            }
            if (what == "assets" || what == "all") {
                if (scriptHost) {
                    scriptHost->requestAssetReload();
                    out["queued"].push_back("assets");
                } else
                    out["skipped"].push_back("assets");
            }
            if (what == "shaders" || what == "all") {
                if (gpuLayer) {
                    const auto stats = gpuLayer->reloadAllShaders();
                    out["shaders"] = {
                        {"matched", stats.matched}, {"installed", stats.installed}, {"failed", stats.failed}};
                    if (stats.matched && stats.matched == stats.installed)
                        out["reloaded"].push_back("shaders");
                    else if (!stats.matched)
                        out["skipped"].push_back("shaders");
                } else
                    out["skipped"].push_back("shaders");
            }
            if (!out["queued"].empty())
                out["paused"] = timeState.paused;
            req.respond(out.dump());
        } else if (method.at("script").get<bool>()) {
            auto r = scriptCtl(m, params.dump());
            if (!r) {
                req.fail(-32000, r.error().message, r.error().code ? r.error().code->str() : err::CTL_1.str());
            } else if (m == "graphics.get" && r.value() == "null") {
                auto display = displayRatesJson();
                if (display.contains("present") &&
                    (!display["present"]["sdr"].is_null() || !display["present"]["hdr"].is_null()))
                    req.respond(
                        nlohmann::json(
                            {{"scope", "gpu-presentation"}, {"renderer", nullptr}, {"display", std::move(display)}})
                            .dump());
                else
                    req.respond("null");
            } else if (m == "graph.get") {
                std::string text = r.takeValue();
                auto graphs = nlohmann::json::parse(text, nullptr, false);
                const auto perf = nlohmann::json::parse(perfJson(), nullptr, false);
                attachGraphTimings(graphs, perf);
                if (!graphs.is_discarded()) text = graphs.dump();
                req.respond(text);
            } else {
                req.respond(r.takeValue());
            }
        } else {
            req.fail(-32601, "unknown method '" + m + "'; see `nova ctl list`", err::CTL_1.str());
        }
    };

    auto finishContactSheet = [&](CaptureJob& job) {
        auto fail = [&](const std::string& reason) {
            if (job.req)
                job.req->fail(-32000, reason, err::IO_1.str());
            else
                outputError = reason;
        };
        if (!job.error.empty())
            return fail(job.error);
        const auto completed = videoPipe ? job.next : job.cells.size();
        if (completed != job.count)
            return fail(
                std::format("{}: captured {} of {} requested frames", job.sheet.string(), completed, job.count));
        if (batch && !sheetStatus)
            return fail(sheetStatus.error().message);
        auto written = batch ? batchSheet.write(job.sheet) : writeContactSheet(job.sheet, job.cells);
        if (!written) {
            log::error(*written.error().code, "app", "contact sheet failed: {}", written.error().message);
            fail(job.sheet.string() + ": " + written.error().message);
            return;
        }
        job.written = true;
        log::info("app", "contact sheet written: {} ({} frames)", job.sheet.string(),
                  videoPipe ? sheetCount : job.cells.size());
        if (job.req) {
            nlohmann::json cells = nlohmann::json::array();
            for (const auto& c : job.cells) cells.push_back({{"label", c.label}, {"path", c.png.string()}});
            job.req->respond(nlohmann::json({{"contact", job.sheet.string()}, {"cells", cells}}).dump());
        }
    };

    // One line every 30 seconds with the memory the process and the GPU use: the soak test of nova package reads the trend from the log.
    auto nextStatsAt = std::chrono::steady_clock::now() + std::chrono::seconds(30);
    while (!scriptStartupError.code) {
        ++loopFrame;
        if (std::chrono::steady_clock::now() >= nextStatsAt) {
            nextStatsAt += std::chrono::seconds(30);
            PROCESS_MEMORY_COUNTERS_EX usage{};
            usage.cb = sizeof(usage);
            GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&usage), sizeof(usage));
            log::info("app", "stats: frame {} private_mb {:.1f} working_set_mb {:.1f} vram_mb {:.1f} v8_mb {:.1f} gpu_objects {}", simFrame, static_cast<double>(usage.PrivateUsage) / (1024.0 * 1024.0),
                      static_cast<double>(usage.WorkingSetSize) / (1024.0 * 1024.0), static_cast<double>(device->videoMemoryUsageMB()), scriptHost ? scriptHost->heapUsedMB() : 0.0,
                      gpuLayer ? gpuLayer->debugInventory().size() : size_t{0});
            log::info("app", "{}", device->videoMemoryReport());
        }
        if (window) {
            if (!window->pumpEvents()) {
                windowClosed = true;
                break;
            }
        }
        if (ctlServer) {
            for (ctl::Request& req : ctlServer->poll()) handleCtl(std::move(req));
        }
        if (scriptHost) {
            bool relative = false, visible = true;
            if (window && scriptHost->takeMouseRequest(relative, visible)) window->setMouseMode(relative, visible);
            bool textOn = false;
            if (window && scriptHost->takeTextInputRequest(textOn)) window->setTextInput(textOn);
            if (scriptHost->quitRequested()) quitRequested = true;   // the game called quit()
        }
        if (quitRequested || upscaling->failure()) break;
        std::vector<ShotResult> finishedShots;
        {
            std::lock_guard lock(statsMutex);
            finishedShots.swap(completedShots);
        }
        for (auto& [tag, files, error] : finishedShots) {
            auto it = shotCallbacks.find(tag);
            if (it == shotCallbacks.end()) continue;
            auto cb = std::move(it->second);
            shotCallbacks.erase(it);
            cb.done(error, files);
        }

        FramePacket packet;
        packet.frame = loopFrame;
        const auto observed = window ? window->state() : platform::WindowState{};
        packet.width = window ? observed.width : options.width;
        packet.height = window ? observed.height : options.height;
        if (window && (packet.width == 0 || packet.height == 0)) {
            // Minimised: nothing to draw, but keep pumping events.
            std::this_thread::sleep_for(std::chrono::milliseconds(16));
            continue;
        }
        // Reflex: sleep until the frame should start, then mark the simulation.
        render::Streamline* sl = upscaling->streamline();
        if (sl) sl->sleep(loopFrame);
        std::vector<platform::InputEvent> liveInput = window ? window->drainInput() : std::vector<platform::InputEvent>{};

        const bool advance = !timeState.paused || timeState.stepRemaining > 0;
        if (!advance)
            livePaused += liveInput.size();
        else if (activeReplay)
            liveSuppressed += liveInput.size();
        if (advance) {
            if (timeState.stepRemaining > 0) --timeState.stepRemaining;
            ++simFrame;
            log::setFrame(simFrame);
            if (options.setFrame == simFrame) {
                const auto value = nlohmann::json::parse(options.setJson);
                change = {{"frame", simFrame}, {"key", options.setKey}, {"requested", value}};
                nlohmann::json params = {{"key", options.setKey}};
                auto before = scriptCtl("param.get", params.dump());
                if (!before) {
                    changeError = before.error().message;
                    break;
                }
                change["before"] = nlohmann::json::parse(before.value());
                params["value"] = value;
                auto applied = scriptCtl("param.set", params.dump());
                if (!applied) {
                    changeError = applied.error().message;
                    break;
                }
                change["readback"] = nlohmann::json::parse(applied.value());
            }
            const bool scriptHeld = scriptHost && scriptHost->simHeld();
            if (options.autoshot != 0 && !autoshotTaken && simFrame >= options.autoshot && !scriptHeld) {
                autoshotTaken = true;
                requestShot(packet, options.novaDir() / "shots" / std::format("f{:04d}", simFrame),
                            {[&](const std::string& error, const auto& files) {
                                autoshotWritten = error.empty() && !files.empty();
                                if (!error.empty())
                                    outputError = error;
                            }});
            }
            if (scriptHost) {
                // Input of this frame: replayed events, events injected over ctl, and (when not replaying) live events.
                std::vector<platform::InputEvent> frameInput;
                if (activeReplay) {
                    while (replayEventIndex < activeReplay->events.size() &&
                           activeReplay->events[replayEventIndex].frame + replayBase <= simFrame) {
                        frameInput.push_back(activeReplay->events[replayEventIndex++].event);
                        ++replayEventsQueued;
                    }
                } else {
                    frameInput = std::move(liveInput);
                }
                const size_t replayCount = activeReplay ? frameInput.size() : 0;
                const size_t liveCount = frameInput.size() - replayCount;
                const size_t injectedCount = injectedInput.size();
                liveQueued += liveCount;
                frameInput.insert(frameInput.end(), injectedInput.begin(), injectedInput.end());
                for (auto& e : frameInput) {
                    if ((e.type == platform::InputEvent::Type::MouseMove || e.hasPosition) &&
                        (!e.clientWidth || !e.clientHeight)) {
                        e.clientWidth = packet.width;
                        e.clientHeight = packet.height;
                    }
                }
                injectedInput.clear();
                if (!options.recordInputFile.empty()) recorder.add(simFrame, frameInput);

                double baseDt = 1.0 / 60.0;
                uint64_t now = nowNs();
                if (!deterministic && !options.speedMax && lastTickNs != 0) baseDt = static_cast<double>(now - lastTickNs) / 1.0e9;
                lastTickNs = now;
                double dt = std::min(baseDt * timeState.scale * (options.speedMax ? 1.0 : options.speed), 0.25);
                uint64_t t0 = nowNs();
                if (sl) sl->marker(render::Streamline::Marker::SimulationStart, loopFrame);
                if (scriptHost->tick(dt, simFrame, input::toJson(frameInput), packet.width, packet.height)) {
                    replayFrameAck += replayCount;
                    injectedFrameAck += injectedCount;
                    liveFrameAck += liveCount;
                }
                if (scriptHost->faulted() && !recoverScript)
                    quitRequested = true;
                if (options.simRun && scriptHost->simFinished()) quitRequested = true;   // nova sim: the game decided the run is over
                if (stateLog.is_open()) {
                    auto hash = scriptCtl("state.hash", "{}");
                    auto j = hash ? nlohmann::json::parse(hash.value(), nullptr, false) : nlohmann::json();
                    stateLog << simFrame << ' ' << (j.is_object() && j.contains("hash") ? j["hash"].get<std::string>() : std::string("-")) << '\n';
                }
                packet.commands = gpuLayer->takeFrame(loopFrame);
                if (sl) sl->marker(render::Streamline::Marker::SimulationEnd, loopFrame);
                {
                    std::lock_guard lock(statsMutex);
                    lastScriptMs = static_cast<double>(nowNs() - t0) / 1.0e6;
                    if (simFrame > kWarmupFrames) gameMs.push_back(lastScriptMs);
                    if (traceTimes)
                        simulationMs.emplace_back(loopFrame, lastScriptMs);
                }
                // Replay checks of this frame run after the script has seen the frame's input.
                while (activeReplay && replayCheckIndex < activeReplay->checks.size() &&
                       activeReplay->checks[replayCheckIndex].frame + replayBase <= simFrame) {
                    const input::ReplayCheck& check = activeReplay->checks[replayCheckIndex++];
                    CheckResult result{check.frame, check.eval, nlohmann::json::parse(check.equalsJson), nullptr, false, {}};
                    auto r = scriptCtl("replay.check", nlohmann::json({{"code", check.eval}}).dump());
                    if (r) {
                        auto reply = nlohmann::json::parse(r.value(), nullptr, false);
                        if (reply.is_object() && reply.size() == 1 && reply.contains("value")) {
                            result.actual = std::move(reply["value"]);
                            result.ok = result.actual == result.expected;
                        } else if (reply.is_object() && reply.contains("error") && reply["error"].is_string()) {
                            result.error = reply["error"].get<std::string>();
                            if (result.error.empty()) result.error = "empty replay evaluation error";
                        } else {
                            result.error = "invalid replay.check response";
                        }
                    } else {
                        result.error = r.error().message;
                    }
                    if (!result.ok) {
                        log::error(err::CTL_2, "replay", "check failed at frame {}: `{}` is {} but the replay expects {}", check.frame,
                                   check.eval, result.error.empty() ? result.actual.dump() : result.error, check.equalsJson);
                    }
                    checkResults.push_back(std::move(result));
                }
                if (options.mix && !scriptHost->faulted() && !mixError.code) {
                    auto block = scriptHost->finishAudioFrame(dt);
                    if (!block) {
                        mixError = makeError(*block.error().code,
                                             std::format("frame {}: {}", simFrame, block.error().message));
                    } else if (!block.value().empty()) {
                        if (!mixStream.is_open()) {
                            std::filesystem::create_directories(options.shotsDir, ec);
                            const auto path = options.shotsDir / "mix.f32";
                            if (ec || std::filesystem::exists(path, ec) || ec) {
                                mixError = makeError(err::IO_1, "mix=1 needs a fresh shots-dir for mix.f32");
                            } else {
                                mixStream.open(path, std::ios::binary);
                                // A late mixer leaves silence before the first active frame.
                                mixStream.seekp(
                                    static_cast<std::streamoff>((simFrame - 1) * block.value().size_bytes()));
                            }
                        }
                        if (!mixError.code &&
                            !mixStream.write(reinterpret_cast<const char*>(block.value().data()),
                                             static_cast<std::streamsize>(block.value().size_bytes())))
                            mixError = makeError(err::IO_1, "cannot write mix.f32");
                    }
                    if (mixError.code)
                        quitRequested = true;
                }
            }
            if (interactiveReplay && activeReplay && simFrame >= replayBase + activeReplay->lastFrame()) {
                activeReplay = nullptr;
                interactiveReplay = false;
            }
            for (auto& job : captures) {
                if (job->done || job->next >= job->count)
                    continue;
                const auto frameNo = job->start + job->next * job->every;
                if (simFrame < frameNo)
                    continue;
                if (packet.screenshot || simFrame != frameNo) {
                    job->error = std::format("capture frame {} unavailable; avoid overlapping screenshots", frameNo);
                    job->next = job->count;
                    continue;
                }
                ++job->next;
                const auto label = frameLabel(frameNo);
                if (!job->req) {
                    packet.requestedCaptureFrame = frameNo;
                    packet.capturedSimFrame = simFrame;
                }
                ++job->outstanding;
                CaptureJob* jp = job.get();
                const auto stem = !job->req && options.shotsByFrame
                                      ? std::format("frame-{:04d}", frameNo)
                                      : job->sheet.stem().string() + std::format("-{:04d}", job->next);
                const auto base = job->sheet.parent_path() / stem;
                requestShot(
                    packet, base,
                    {[jp, label, videoPipe](const std::string& error, const std::vector<std::filesystem::path>& files) {
                        --jp->outstanding;
                        if (!error.empty() && jp->error.empty())
                            jp->error = error;
                        if (error.empty() && !videoPipe && !files.empty())
                            jp->cells.push_back({files[0], label});
                    }});
            }
        } else {
            packet.hold = true;
            log::setFrame(simFrame);
        }
        if (!pendingShots.empty() && !packet.screenshot) {
            PendingShot shot = std::move(pendingShots.front());
            pendingShots.erase(pendingShots.begin());
            requestShot(packet, shot.base, std::move(shot.cb));
        }
        if (!packet.hold) {
            // Step requests complete once the last requested frame has been produced.
            for (auto it = stepWaits.begin(); it != stepWaits.end();) {
                if (simFrame >= it->target) {
                    it->req.respond(timeJson());
                    it = stepWaits.erase(it);
                } else {
                    ++it;
                }
            }
        }
        // Contact sheets are finished when every requested frame has been captured and written.
        for (auto& job : captures) {
            if (job->done || job->next < job->count || job->outstanding != 0)
                continue;
            job->done = true;
            finishContactSheet(*job);
        }
        const bool held = packet.hold;
        queue.push(std::move(packet));
        if (held) {
            std::this_thread::sleep_for(std::chrono::milliseconds(8));
        } else if (options.fps != 0 && !options.speedMax) {
            // Frame cap: sleep to the next frame boundary (also keeps headless runs in real time for hot reload tests).
            const auto period = std::chrono::nanoseconds(1000000000ull / options.fps);
            nextFrameAt = std::max(nextFrameAt + period, std::chrono::steady_clock::now());
            std::this_thread::sleep_until(nextFrameAt);
        }
        if (lastFrame != 0 && simFrame >= lastFrame && advance && stepWaits.empty() && !(scriptHost && scriptHost->simHeld()) &&
            (options.autoshot == 0 || autoshotTaken)) {
            break;
        }
    }
    if (mixStream.is_open()) {
        mixStream.close();
        if (!mixStream && !mixError.code)
            mixError = makeError(err::IO_1, "cannot finish mix.f32");
    }
    queue.close();
    renderThread.join();
    for (const auto& sample : renderer->finishTimers()) addGpuSample(sample);
    if (render::Streamline* sl = upscaling->streamline()) {
        // turn frame generation off, present a few more frames, then release Streamline.
        sl->beginShutdown();
        for (uint64_t i = 1; i <= 4; ++i) {
            FramePacket idle;
            idle.frame = loopFrame + i;
            idle.hold = true;
            (void)renderer->render(idle, nullptr, nullptr);
        }
    }
    log::setFrame(simFrame);
    // Screenshots finished by the last packets.
    for (auto& [tag, files, error] : completedShots) {
        auto it = shotCallbacks.find(tag);
        if (it == shotCallbacks.end()) continue;
        auto cb = std::move(it->second);
        shotCallbacks.erase(it);
        cb.done(error, files);
    }
    completedShots.clear();
    for (auto& job : captures) {
        if (!job->done && job->outstanding == 0) {
            job->done = true;
            finishContactSheet(*job);
        }
    }
    // Requests still waiting when the engine leaves get an error instead of a hung client.
    for (auto& [tag, cb] : shotCallbacks) cb.done("screenshot request did not finish", {});
    shotCallbacks.clear();
    for (auto& w : stepWaits) w.req.fail(-32000, "the engine exited before the requested frames ran", err::CTL_1.str());
    stepWaits.clear();
    for (auto& job : captures) {
        if (!job->done && job->req) job->req->fail(-32000, "the engine exited before the capture finished", err::CTL_1.str());
    }
    nlohmann::json graphics = nullptr;
    std::string stateHash;
    if (scriptHost && !scriptHost->faulted()) {
        auto active = scriptHost->eval("JSON.stringify(globalThis.__novaGraphics ?? null)", "graphics.snapshot");
        if (active) {
            auto snapshot = nlohmann::json::parse(active.value(), nullptr, false);
            if (snapshot.is_object())
                graphics = std::move(snapshot);
        }
        auto hash = scriptCtl("state.hash", "{}");
        if (hash) {
            auto j = nlohmann::json::parse(hash.value(), nullptr, false);
            if (j.is_object() && j.contains("hash")) stateHash = j["hash"].get<std::string>();
        }
    }
    std::string simJson = scriptHost ? scriptHost->simResult() : std::string();
    if (!options.recordInputFile.empty()) {
        if (auto saved = recorder.save(options.recordInputFile, deterministic, seed); !saved) {
            outputError = saved.error().message;
            log::error(*saved.error().code, "app", "{}", saved.error().message);
        } else {
            log::info("app", "input recording written: {} ({} events)", options.recordInputFile.string(), recorder.size());
        }
    }
    uint64_t failedChecks = 0;
    nlohmann::json checkArray = nlohmann::json::array();
    for (const auto& c : checkResults) {
        if (!c.ok) ++failedChecks;
        checkArray.push_back({{"frame", c.frame}, {"eval", c.eval}, {"expected", c.expected}, {"actual", c.actual}, {"ok", c.ok}});
        if (!c.error.empty()) checkArray.back()["evaluation_error"] = c.error;
    }
    const bool replayComplete = replayFrameAck == replayEventsPlanned && checkResults.size() == replayChecksPlanned;
    std::string contactPath;
    for (auto& job : captures)
        if (job->written)
            contactPath = job->sheet.string();

    // ---- teardown and audit ------------------------------------------------------------------------------------
    if (cpuMs.empty()) cpuMs = cpuAll;
    if (gpuMs.empty()) gpuMs = gpuAll;
    uint64_t vramMB = device->videoMemoryUsageMB();
    if (gpuLayer)
        gpuLayer->finishNativeProbes();
    const auto& target = options.pixel;
    gpu::Gpu::PixelSample pixel;
    if (target.frame) {
        if (gpuLayer)
            pixel = gpuLayer->pixelSample();
        else
            pixel.state = "gpu_unavailable";
    }
    const std::string finalDisplay = displayRatesJson().dump();
    const std::string finalUpscaling = upscaling->reportJson();
    const Error graphicsError = upscaling->failure() ? *upscaling->failure() : Error{};
    std::string finalPasses = "[]";
    if (gpuLayer) {
        nlohmann::json arr = nlohmann::json::array();
        for (const auto& pt : gpuLayer->passTimings()) arr.push_back({{"name", pt.name}, {"gpu_ms", pt.ms}});
        finalPasses = arr.dump();
    }
    const std::string finalScript = scriptJson().dump();
    bool scriptFaulted = scriptHost ? scriptHost->faulted() : false;
    const auto audioUsage = script::Host::audioUsageJson();
    const auto lastFailure = scriptHost ? scriptHost->lastCallbackFailure() : "null";
    scriptHost.reset();
    renderer.reset();
    const uint64_t commandErrors = gpuLayer ? gpuLayer->commandErrorCount() : 0;
    if (gpuLayer) {
        gpuLayer->shutdown();
        gpuLayer.reset();
    }
    upscaling.reset();
    swapChain.reset();
    rhi::ShutdownReport audit = device->shutdown();
    uint64_t gpuErrors = std::max<uint64_t>(audit.validationErrors, device->validationErrorCount());
    device.reset();
    window.reset();
    tasks.shutdown();

    bool validationOn = effectiveValidation != rhi::ValidationMode::Off;
    bool failed = validationOn && (gpuErrors > 0 || audit.liveObjects > 0);
    log::info("app", "exit: {} frames, validation errors {}, live objects {}", framesRendered, gpuErrors, audit.liveObjects);
    std::string extra = std::format(
        "\"frames\":{},\"sim_frames\":{},\"shots\":{},{},\"startup_ms\":{:.0f},"
        "\"perf\":{{\"game_ms_p50\":{:.3f},\"game_ms_p95\":{:.3f},\"game_ms_p99\":{:.3f},\"cpu_ms_p50\":{:.3f},\"cpu_"
        "ms_p95\":{:.3f},\"cpu_ms_p99\":{:.3f},\"gpu_ms_p50\":{:.3f},\"gpu_ms_p95\":{:.3f},"
        "\"gpu_ms_p99\":{:.3f},\"frame_ms_p50\":{:.3f},\"frame_ms_p99\":{:.3f},\"frame_ms_max\":{:.3f},\"vram_mb\":{},"
        "\"passes\":{}}},"
        "\"display\":{},\"upscaling\":{},\"gpu_command_errors\":{},"
        "\"validation\":{{\"enabled\":{},\"errors\":{},\"live_objects\":{},\"audited\":{}}},\"window_closed\":{},"
        "\"script\":{},\"state_hash\":\"{}\",\"deterministic\":{},\"contact\":\"{}\","
        "\"replay\":{{\"protocol\":1,\"events_planned\":{},\"events_queued\":{},\"events_frame_ack\":{},\"checks_"
        "planned\":{},\"complete\":{},"
        "\"checks\":{},\"failed\":{},\"results\":{}}},\"sim\":{}",
        framesRendered, simFrame, jsonPathArray(shots), summaryBase(adapter.name), firstFrameMs,
        percentile(gameMs, 0.5), percentile(gameMs, 0.95), percentile(gameMs, 0.99), percentile(cpuMs, 0.5),
        percentile(cpuMs, 0.95), percentile(cpuMs, 0.99), percentile(gpuMs, 0.5), percentile(gpuMs, 0.95),
        percentile(gpuMs, 0.99), percentile(frameMs, 0.5), percentile(frameMs, 0.99),
        frameMs.empty() ? 0.0 : *std::max_element(frameMs.begin(), frameMs.end()), vramMB, finalPasses, finalDisplay,
        finalUpscaling, commandErrors, validationOn ? "true" : "false", gpuErrors, audit.liveObjects,
        audit.audited ? "true" : "false", windowClosed ? "true" : "false", finalScript, stateHash,
        deterministic ? "true" : "false", log::jsonEscape(contactPath), replayEventsPlanned, replayEventsQueued,
        replayFrameAck, replayChecksPlanned, replayComplete ? "true" : "false", checkResults.size(), failedChecks,
        checkArray.dump(), simJson.empty() ? std::string("null") : simJson);
    extra += std::format(R"(,"input":{})", inputReport().dump());
    if (target.frame) {
        nlohmann::json report = {
            {"write_frame", target.frame},
            {"command_index", target.command},
            {"texture", std::to_string(target.texture)},
            {"mip", target.mip},
            {"xy", {target.x, target.y}},
            {"state", pixel.state},
            {"name", pixel.name},
            {"format", pixel.format},
            {"mip_px", {pixel.width, pixel.height}},
            {"op", pixel.operation},
            {"scope",
             "Raw bytes at one mip texel around this run's whole command including clears. Prior writes do not "
             "guarantee initialization. No cause or final visibility inferred. Readback affects timing."}};
        if (!pixel.shader.empty()) {
            report["shader"] = pixel.shader;
            report["version"] = pixel.version;
        }
        if (!pixel.entry.empty())
            report["entry"] = pixel.entry;
        if (!pixel.before.empty())
            report["before"] = pixel.before;
        if (!pixel.after.empty())
            report["after"] = pixel.after;
        extra += std::format(R"(,"pixel":{})", report.dump());
    }
    if (traceTimes) {
        std::sort(packetGpuMs.begin(), packetGpuMs.end());
        const nlohmann::json samples = {{"gpu_by_packet_ms", packetGpuMs},
                                        {"simulation_order_packet_ms", simulationMs}};
        extra += std::format(R"(,"timings":{})", samples.dump());
    }
    extra += std::format(R"(,"graphics":{},"lastCallbackFailure":{},"audio_usage":{})", graphics.dump(), lastFailure,
                         audioUsage);
    log::shutdown();
    if (graphicsError.code) {
        extra += std::format(",\"error\":\"{}\",\"message\":\"{}\"", graphicsError.code->str(), log::jsonEscape(graphicsError.message));
        if (graphicsError.code == &err::UPSCALE_3) return printSummary("environment", 4, extra);
        return printSummary("render-error", 1, extra);
    }
    if (scriptStartupError.code) {
        extra += std::format(",\"error\":\"{}\",\"message\":\"{}\"", scriptStartupError.code->str(),
                             log::jsonEscape(scriptStartupError.message));
        return printSummary("script-error", 1, extra);
    }
    if (scriptFaulted) {
        const auto callback = nlohmann::json::parse(lastFailure, nullptr, false);
        const auto code = callback.is_object() ? callback.value("code", err::SCRIPT_3.str()) : err::SCRIPT_3.str();
        const auto cause = callback.is_object() ? callback.value("message", "unrecovered script failure")
                                                : "unrecovered script failure";
        extra += std::format(R"(,"error":"{}","message":"{}")", log::jsonEscape(code), log::jsonEscape(cause));
        return printSummary("script-error", 1, extra);
    }
    if (options.setFrame) {
        extra += std::format(R"(,"set_at":{})", change.dump());
        if (!changeError.empty() || change.is_null()) {
            const auto reason = changeError.empty() ? "set-at frame was not reached" : changeError;
            extra += std::format(R"(,"error":"{}","message":"{}")", err::CTL_1.str(), log::jsonEscape(reason));
            return printSummary("parameter-error", 2, extra);
        }
    }
    if (mixError.code) {
        extra +=
            std::format(R"(,"error":"{}","message":"{}")", mixError.code->str(), log::jsonEscape(mixError.message));
        return printSummary("mix-error", 1, extra);
    }
    if (commandErrors > 0) {
        extra += std::format(",\"error\":\"{}\",\"message\":\"{} GPU command(s) could not execute; see the engine log\"", err::GPU_7.str(), commandErrors);
        return printSummary("render-error", 1, extra);
    }
    if (target.frame && pixel.state != "changed" && pixel.state != "unchanged" && pixel.state != "no_prior_write") {
        extra += std::format(
            R"(,"error":"{}","message":"pixel: {}. Check this run's display.present trace and mip coordinates.")",
            err::GPU_7.str(), pixel.state);
        return printSummary("pixel-error", 2, extra);
    }
    if (options.autoshot && !autoshotWritten && outputError.empty())
        outputError = "autoshot frame was not reached";
    if (!outputError.empty()) {
        extra += std::format(R"(,"error":"{}","message":"{}")", err::IO_1.str(), log::jsonEscape(outputError));
        return printSummary("output-error", 1, extra);
    }
    if (!replayComplete)
        return printSummary("replay-incomplete", 2, extra);
    if (failedChecks > 0) return printSummary("replay-failed", 2, extra);
    return printSummary(failed ? "validation-errors" : "ok", failed ? 1 : 0, extra);
}

}  // namespace

int runCommandLine(const std::vector<std::string>& args) {
    processStartNs();
    platform::ProcessConfig pc;
    pc.command = args.empty() ? "nova" : args[0];
    platform::initProcess(pc);

    // A packaged game: data/game.pak next to the executable makes the program run that game; every argument is a key=value option.
    if (const auto archive = platform::exeDir() / "data" / "game.pak"; std::filesystem::exists(archive)) {
        auto opened = pak::Pak::open(archive);
        if (!opened) {
            std::printf("{\"nova\":\"run\",\"result\":\"error\",\"exit\":1,\"message\":\"%s\"}\n", log::jsonEscape(opened.error().message).c_str());
            return 1;
        }
        pak::mount(opened.takeValue());
        std::vector<std::string> packagedArgs = {platform::exeDir().string()};
        packagedArgs.insert(packagedArgs.end(), args.begin(), args.end());
        return runProject(packagedArgs);
    }

    if (args.size() == 2 && args[0] == "version" && args[1] == "--contracts") {
        nlohmann::json options = nlohmann::json::object();
#define NOVA_RUN_OPTION(id, name, domain) options[name] = domain;
#include "run_options.def"
#undef NOVA_RUN_OPTION
        const auto project = nlohmann::json::parse(
#include "project_options.def"
        );
        const nlohmann::json data = {
            {"version", versionString()},  {"project", project},
            {"config", buildConfigName()}, {"options", options},
            {"methods", controlMethods()}, {"replay", nlohmann::json::parse(input::replayContract())}};
        std::printf("%s\n", data.dump().c_str());
        return 0;
    }
    if (args.empty() || args[0] == "version") {
        std::printf("{\"nova\":\"version\",\"result\":\"ok\",\"exit\":0,\"version\":\"%s\",\"config\":\"%s\"}\n",
                    versionString(), buildConfigName());
        return 0;
    }
    if (args[0] == "run") {
        return runProject(std::vector<std::string>(args.begin() + 1, args.end()));
    }
    if (args[0] == "streamline") {
        return runStreamlineProbe(std::vector<std::string>(args.begin() + 1, args.end()));
    }
    if (args[0] == "cook") {
        return runCook(std::vector<std::string>(args.begin() + 1, args.end()));
    }
    std::printf("{\"nova\":\"%s\",\"result\":\"usage-error\",\"exit\":5,\"message\":\"unknown command; use run, cook, streamline or version\"}\n",
                log::jsonEscape(args[0]).c_str());
    return 5;
}

}  // namespace nova::app
