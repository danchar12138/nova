#include "nova/app/run.h"

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <deque>
#include <format>
#include <mutex>
#include <thread>

#include "nova/app/frame_renderer.h"
#include "nova/app/options.h"
#include "nova/core/clock.h"
#include "nova/core/fatal.h"
#include "nova/core/log.h"
#include "nova/core/profile.h"
#include "nova/core/tasks.h"
#include "nova/core/version.h"
#include "nova/gpu/gpu.h"
#include "nova/platform/adapter.h"
#include "nova/platform/system.h"
#include "nova/platform/window.h"
#include "nova/rhi/device.h"
#include "nova/rhi/swapchain.h"
#include "nova/script/host.h"

#include <d3d12.h>

namespace nova::app {
namespace {

// Hand-off between the game thread and the render thread: the game thread may run at most one frame ahead (PLAN 3.4).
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

// The engine checkout (or install) that holds lib/nova and the downloaded tools: the nearest ancestor of the executable
// directory that contains lib/nova/index.ts.
std::filesystem::path findEngineRoot() {
    std::error_code ec;
    std::filesystem::path dir = platform::exeDir();
    for (int i = 0; i < 6 && !dir.empty(); ++i) {
        if (std::filesystem::exists(dir / "lib" / "nova" / "index.ts", ec)) return dir;
        dir = dir.parent_path();
    }
    return {};
}

int printSummary(const std::string& result, int exitCode, const std::string& extra) {
    std::printf("{\"nova\":\"run\",\"result\":\"%s\",\"exit\":%d%s%s}\n", result.c_str(), exitCode,
                extra.empty() ? "" : ",", extra.c_str());
    std::fflush(stdout);
    return exitCode;
}

// Failure injection for the acceptance tests of PLAN P1-4 and P1-5. Present only in Debug and Dev builds.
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

    rhi::DeviceDesc dd;
    dd.adapter = adapter;
    dd.validation = options.validation;
    dd.crashDir = options.novaDir() / "crash";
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
    injectAtStart(options, device.get());

    uint32_t width = window ? window->width() : options.width;
    uint32_t height = window ? window->height() : options.height;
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
    bool hdr = options.hdr == HdrMode::On || (options.hdr == HdrMode::Auto && displayHdr);
    log::info("gpu", "display HDR10: {}, HDR render path: {}", displayHdr ? "yes" : "no", hdr ? "on" : "off");

    // ---- scripts and the GPU layer: only projects with an entry module get them -------------------------------------
    const std::filesystem::path engineRoot = findEngineRoot();
    const bool hasScript = std::filesystem::exists(options.project / options.entry, ec);
    std::unique_ptr<gpu::Gpu> gpuLayer;
    std::unique_ptr<script::Host> scriptHost;
    if (hasScript) {
        if (engineRoot.empty()) {
            fatal(err::ENV_1, "app", "cannot find the engine's lib/nova next to the executable (looked in 6 parent directories)");
        }
        gpu::GpuDesc gd;
        gd.device = device.get();
        gd.shaderDir = options.project / "shaders";
        gd.engineShaderDir = engineRoot / "lib" / "shaders";
        auto g = gpu::Gpu::create(gd);
        if (!g) {
            fatal(*g.error().code, "gpu", g.error().message);
        }
        gpuLayer = g.takeValue();
    }

    FrameRenderer::Desc rd;
    rd.gpu = gpuLayer.get();
    rd.clearColor = options.clearColor;
    rd.hdr = hdr;
    rd.vsync = options.vsync;
    auto rendererResult = FrameRenderer::create(*device, swapChain.get(), width, height, rd);
    if (!rendererResult) {
        fatal(*rendererResult.error().code, "gpu", rendererResult.error().message);
    }
    std::unique_ptr<FrameRenderer> renderer = rendererResult.takeValue();

    if (hasScript) {
        script::HostConfig hc;
        hc.projectDir = options.project;
        hc.libDir = engineRoot / "lib";
        hc.cacheDir = options.novaDir() / "cache";
        hc.esbuildExe = engineRoot / "third_party" / "_downloads" / "esbuild" / "package" / "esbuild.exe";
        hc.exeDir = platform::exeDir();
        hc.entry = options.entry;
        hc.watch = options.hotReload;
        hc.inspectPort = options.inspectPort;
#if !defined(NOVA_CONFIG_SHIPPING)
        hc.exposeGc = true;
#endif
        script::HostServices services;
        services.gpu = gpuLayer.get();
        services.shadersChanged = [&](const std::vector<std::filesystem::path>& files) { gpuLayer->shadersChanged(files); };
        auto h = script::Host::create(hc, services);
        if (!h) {
            fatal(*h.error().code, "script", h.error().message);
        }
        scriptHost = h.takeValue();
        // A failing entry module is logged and leaves the engine running; the next successful hot reload resumes it.
        (void)scriptHost->load();
    }

    // ---- frame loop: game thread (this one) produces packets, the render thread consumes them -------------------
    PacketQueue queue;
    std::vector<std::filesystem::path> shots;
    std::vector<double> cpuMs, gpuMs;
    std::mutex statsMutex;
    uint64_t framesRendered = 0;
    double firstFrameMs = 0.0;

    std::thread renderThread([&] {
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
            auto r = renderer->render(packet, &stats, &frameShots);
            if (!r) {
                std::filesystem::path report;
                if (r.error().code == &err::GPU_3 || device->checkDeviceRemoved(&report)) {
                    device->checkDeviceRemoved(&report);
                    fatal(err::GPU_3, "gpu", std::format("the GPU device was removed during frame {}; DRED report: {}",
                                                         packet.frame, report.string()));
                }
                fatal(*r.error().code, "gpu", r.error().message);
            }
            std::lock_guard lock(statsMutex);
            ++framesRendered;
            if (framesRendered == 1) {
                device->waitIdle();
                firstFrameMs = millisecondsSinceStart();
                log::info("app", "first frame rendered {:.0f} ms after process start", firstFrameMs);
            }
            cpuMs.push_back(stats.cpuMs);
            if (stats.gpuMs >= 0) gpuMs.push_back(stats.gpuMs);
            shots.insert(shots.end(), frameShots.begin(), frameShots.end());
        }
    });

    uint64_t lastFrame = options.autoshot ? options.autoshot : options.frames;
    uint64_t frame = 0;
    bool windowClosed = false;
    uint64_t lastTickNs = 0;
    auto nextFrameAt = std::chrono::steady_clock::now();
    while (true) {
        ++frame;
        log::setFrame(frame);
        if (window) {
            if (!window->pumpEvents()) {
                windowClosed = true;
                --frame;
                break;
            }
        }
        FramePacket packet;
        packet.frame = frame;
        packet.width = window ? window->width() : options.width;
        packet.height = window ? window->height() : options.height;
        if (window && (packet.width == 0 || packet.height == 0)) {
            // Minimised: nothing to draw, but keep pumping events.
            --frame;
            std::this_thread::sleep_for(std::chrono::milliseconds(16));
            continue;
        }
        if (options.autoshot != 0 && frame == options.autoshot) {
            packet.screenshot = true;
            packet.screenshotBase = options.novaDir() / "shots" / std::format("f{:04d}", frame);
        }
        if (scriptHost) {
            uint64_t now = nowNs();
            double dt = lastTickNs == 0 ? 1.0 / 60.0 : static_cast<double>(now - lastTickNs) / 1.0e9;
            lastTickNs = now;
            scriptHost->tick(std::min(dt, 0.25), frame);
            packet.commands = gpuLayer->takeFrame(frame);
        }
        queue.push(std::move(packet));
        if (options.fps != 0) {
            // Frame cap: sleep to the next frame boundary (also keeps headless runs in real time for hot reload tests).
            const auto period = std::chrono::nanoseconds(1000000000ull / options.fps);
            nextFrameAt = std::max(nextFrameAt + period, std::chrono::steady_clock::now());
            std::this_thread::sleep_until(nextFrameAt);
        }
        if (lastFrame != 0 && frame >= lastFrame) {
            break;
        }
    }
    queue.close();
    renderThread.join();
    log::setFrame(frame);

    // ---- teardown and audit ------------------------------------------------------------------------------------
    uint64_t vramMB = device->videoMemoryUsageMB();
    uint64_t scriptLoads = scriptHost ? scriptHost->loadCount() : 0;
    bool scriptFaulted = scriptHost ? scriptHost->faulted() : false;
    scriptHost.reset();
    renderer.reset();
    if (gpuLayer) {
        gpuLayer->shutdown();
        gpuLayer.reset();
    }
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
        "\"frames\":{},\"shots\":{},{},\"startup_ms\":{:.0f},"
        "\"perf\":{{\"cpu_ms_p50\":{:.3f},\"gpu_ms_p50\":{:.3f},\"vram_mb\":{}}},"
        "\"validation\":{{\"enabled\":{},\"errors\":{},\"live_objects\":{},\"audited\":{}}},\"window_closed\":{},"
        "\"script\":{{\"loads\":{},\"faulted\":{}}}",
        framesRendered, jsonPathArray(shots), summaryBase(adapter.name), firstFrameMs, percentile(cpuMs, 0.5),
        percentile(gpuMs, 0.5), vramMB, validationOn ? "true" : "false", gpuErrors, audit.liveObjects,
        audit.audited ? "true" : "false", windowClosed ? "true" : "false", scriptLoads, scriptFaulted ? "true" : "false");
    log::shutdown();
    return printSummary(failed ? "validation-errors" : "ok", failed ? 1 : 0, extra);
}

}  // namespace

int runCommandLine(const std::vector<std::string>& args) {
    processStartNs();
    platform::ProcessConfig pc;
    pc.command = args.empty() ? "nova" : args[0];
    platform::initProcess(pc);

    if (args.empty() || args[0] == "version") {
        std::printf("{\"nova\":\"version\",\"result\":\"ok\",\"exit\":0,\"version\":\"%s\",\"config\":\"%s\"}\n",
                    versionString(), buildConfigName());
        return 0;
    }
    if (args[0] == "run") {
        return runProject(std::vector<std::string>(args.begin() + 1, args.end()));
    }
    std::printf("{\"nova\":\"%s\",\"result\":\"usage-error\",\"exit\":5,\"message\":\"unknown command; use run or version\"}\n",
                log::jsonEscape(args[0]).c_str());
    return 5;
}

}  // namespace nova::app
