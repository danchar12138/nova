#pragma once

// V8 script host: one isolate on the game thread, ES modules bundled by esbuild, source
// maps so errors name TS lines, console routed to the JSONL log, hot reload that never takes the engine down.

#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova {
class TaskSystem;
}

namespace nova::platform {
class Window;
}

namespace nova::gpu {
class Gpu;
}

namespace nova::script {

struct HostConfig {
    std::filesystem::path projectDir;   // absolute project directory
    std::filesystem::path libDir;       // engine/ directory containing the TypeScript library
    std::filesystem::path cacheDir;     // bundle output, usually <project>/.nova/cache
    std::filesystem::path esbuildExe;   // build/dependencies/esbuild/package/esbuild.exe
    std::filesystem::path exeDir;       // directory with icudtl.dat
    std::string entry = "src/main.ts";  // relative to projectDir
    bool exposeGc = false;              // adds a global gc() for leak tests (Debug and Dev only)
    bool watch = true;                  // hot reload
    int inspectPort = 0;                // V8 inspector port, 0 = off
    bool deterministic = false;         // seeded Math.random, deterministic Date.now
    uint64_t seed = 0;                  // seed of nova.random / Math.random in deterministic mode
    bool simRun = false;                // started by `nova sim` (native.config.sim)
    bool hdr = false;                   // the HDR render path is on (native.config.hdr)
    std::string renderConfigJson = "{}";   // upscaler, quality, frame generation and Reflex settings (native.config.render)
    uint32_t windowWidth = 1280;        // initial render size in pixels (native.config.width / height)
    uint32_t windowHeight = 720;
};

struct HostServices {
    platform::Window* window = nullptr;
    gpu::Gpu* gpu = nullptr;
    TaskSystem* tasks = nullptr;        // Borrowed for synchronous work on disjoint native spans.
    std::filesystem::path projectDir;   // sandbox root for fs/asset calls
    /// Packaged game: files are read from the mounted game archive first, and `.nova/` and `saves/` live in this
    /// writable user directory instead of next to the executable.
    std::filesystem::path userDir;
    /// Called with the changed .slang / .slangh files so the GPU layer can recompile affected shaders.
    std::function<void(const std::vector<std::filesystem::path>&)> shadersChanged;
};

class Host {
public:
    static Result<std::unique_ptr<Host>> create(const HostConfig& config, const HostServices& services);
    ~Host();
    Host(const Host&) = delete;
    Host& operator=(const Host&) = delete;

    /// Bundles and runs the entry module. A failure is logged and leaves the host alive but paused; the next
    /// successful hot reload resumes it.
    Result<void> load();

    /// Per-frame work on the game thread: hot reload, timers, microtasks and the script's frame callbacks.
    /// `inputJson` is a JSON array of the input events of this frame (see nova/input/replay.h), empty for none.
    /// Pass frame target pixels to update script dimensions before timers and input. Omit both to keep the size.
    /// True only for an explicit acknowledgement from the completed script frame, not gameplay evidence.
    bool tick(double dtSeconds, uint64_t frame, const std::string& inputJson = {}, uint32_t width = 0,
              uint32_t height = 0);

    /// Rebundles and reloads the entry module at the next tick, as if a source file had changed.
    /// Returns the next attempt number; requests before the next tick coalesce.
    uint64_t requestReload();
    /// Latest attempt and pending script rebuild, or empty before the first reload request.
    std::string reloadJson() const;
    /// Asks the script to reload every asset (texture, glTF model, sound) it loaded from a file, in place (`ctl reload what=assets`). Changed files are found by the watcher on their own.
    void requestAssetReload();

    /// True when the last load or callback threw: script callbacks are paused until a reload succeeds.
    bool faulted() const;
    /// JSON for the last callback failure, retained even after hot recovery (null when none).
    std::string lastCallbackFailure() const;
    // Native mixer activity since the latest script load. No device output measurement.
    static std::string audioUsageJson();
    // Start before module initialization. Read once after all script work for each 60 Hz step.
    void beginAudioCapture();
    Result<std::span<const float>> finishAudioFrame(double dt);
    /// `nova sim`: the result the script reported with sim.report (JSON object text, empty when none) and whether it called sim.finish().
    std::string simResult() const;
    bool simFinished() const;
    /// True while the script asked the engine to wait (sim.hold): the run neither ends at frames=N nor takes the autoshot yet.
    bool simHeld() const;
    /// True once the script called quit().
    bool quitRequested() const;
    /// True once after the script called setMouse(): the requested mouse mode of the window.
    bool takeMouseRequest(bool& relative, bool& visible) const;
    /// True once after the script called windowSetTextInput(): whether the window should deliver typed text.
    bool takeTextInputRequest(bool& on) const;
    /// Number of successful (re)loads, including the first.
    uint64_t loadCount() const;
    std::string loadedScriptsJson() const;
    /// Unix time in milliseconds when the most recent reload became active (0 before the first load).
    int64_t lastLoadUnixMs() const;

    /// Evaluates a script snippet in the current context and returns the result converted to a string (for tests and
    /// `ctl eval`). Exceptions are returned as errors with the mapped TS position.
    Result<std::string> eval(const std::string& source, const std::string& name = "eval");

    /// Megabytes of the V8 heap in use (the soak test of nova package logs it to tell script garbage from native growth).
    double heapUsedMB() const;

    /// Runs a garbage collection (requires exposeGc).
    void collectGarbage();

    struct Impl;  // defined in host.cpp

private:
    Host();
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::script
