#pragma once

// `nova run <project> key=value ...` options and settings from nova.json.

#include <array>
#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

#include "nova/core/result.h"
#include "nova/gpu/gpu.h"
#include "nova/platform/window.h"
#include "nova/rhi/device.h"

namespace nova::app {

/// `hdr=`: Auto = HDR when the display is HDR10; On = scRGB (RGBA16F, linear Rec.709, 1.0 = 80 nit); Pq = HDR10 (R10G10B10A2, ST.2084 PQ, Rec.2020).
enum class HdrMode { Auto, On, Off, Pq };
/// `upscaler=`: who turns the (possibly lower resolution) frame into the output image. Taa = the engine's own temporal pass.
enum class UpscalerMode { Auto, Dlss, Fsr, Taa, Off };

struct RunOptions {
    std::filesystem::path project;       // absolute project directory
    std::string projectName = "nova";
    uint64_t autoshot = 0;               // 0 = off; otherwise screenshot this frame (1-based) and exit
    uint64_t frames = 0;                 // 0 = run until the window is closed
    bool headless = false;
    std::string adapter = "auto";
    uint32_t width = 1280;
    uint32_t height = 720;
    platform::WindowMode window = platform::WindowMode::Windowed;
    rhi::ValidationMode validation = rhi::ValidationMode::Off;
    bool validationExplicit = false;  // set by validation=...; the build default silently degrades, an explicit request does not
    HdrMode hdr = HdrMode::Auto;
    bool vsync = false;
    UpscalerMode upscaler =
        UpscalerMode::Taa;  // default keeps the native-resolution TAA; auto is a stable alias for TAA
    std::string quality = "quality";             // dlaa | quality | balanced | performance | ultra
    uint32_t frameGeneration = 1;                // frames shown per rendered frame: 1 = off, 2..4
    bool reflex = false;
    bool reflexExplicit = false;
    std::string denoiser;                // denoiser= (auto | rr | nrd) overrides nova.json render.denoiser; empty: not set
    std::string debugView;               // debug=<view>: starts with a debug view (normal, albedo, gi, ...; see Renderer.debugView); empty: final image
    std::string toneMapping;  // tonemap=aces|aces2|reinhard|cineon|agx|neutral|linear|none: overrides nova.json
                              // render.toneMapping (empty: the project decides)
    double paperWhiteNits = 0;           // paper-white=N and peak-nits=N: HDR output luminances in nits, override nova.json render.paperWhiteNits / peakNits (0: not set)
    double peakNits = 0;
    std::string giMode;                  // gi=on|off: switches the dynamic global illumination (empty: the project decides)
    std::vector<std::string> packageModes;
    bool packageDlss = true;
    bool packageFsr = true;
    std::string renderMode = "raster";   // raster | reference | pt | hybrid (mode=); the renderer in engine/render decides what it supports
    uint32_t spp = 0;                    // spp=N: samples per pixel the reference renderer converges to (0 = keep accumulating)
    std::string view;                    // view=<name>: a camera position defined by the project (renderConfig.view); benchmark scenes define a, b, c
    uint32_t spf = 0;                    // spf=N: samples per frame of the reference renderer (0 = adaptive)
    std::string renderSection;           // raw JSON text of nova.json "render" (scripts read their own keys from renderConfig.extra)
    std::string inject;                  // failure injection for tests (Debug and Dev builds only)
    std::array<float, 4> clearColor = {0.1f, 0.1f, 0.12f, 1.0f};
    std::string entry = "src/main.ts";   // script entry module, relative to the project (nova.json "entry")
    std::string entrySource = "default";
    std::string configuredEntry;         // before the first command-line override
    int inspectPort = 0;                 // V8 inspector (Chrome DevTools protocol) port, 0 = off
    uint32_t fps = 0;                    // frame rate cap, 0 = uncapped
    bool ctlEnabled = true;              // the control pipe (ctl=0 turns it off)
    bool deterministic = false;          // fixed 1/60 s steps and seeded randomness (implied by seed= and input=)
    bool seedSet = false;
    uint64_t seed = 0;
    bool simRun = false;                 // sim=1: the run belongs to `nova sim`; sim.finish() ends it
    bool speedMax = false;               // speed=max: fixed steps, no frame cap
    double speed = 1.0;                  // speed=N: simulated time passes N times faster than real time
    std::filesystem::path inputFile;     // input=<replay.json>, relative paths resolve against the project
    std::filesystem::path recordInputFile;  // record-input=<out.json>
    std::filesystem::path
        shotsDir;  // shots-dir= overrides the contact sequence directory only; relative to the project.
    bool shareShots = false;             // byte-identical PNGs in the same offline batch may share storage
    bool mix = false;                    // capture offline stereo blocks alongside deterministic shots
    bool hasShots = false;               // Positive simulation frames, inclusive.
    bool shotsByFrame = false;           // Use frame-NNNN instead of contact ordinals.
    uint64_t shotsStart = 0, shotsEnd = 0, shotsEvery = 1;
    bool engineCache = true;             // engine-cache=0 restricts shader caching to this project.
    bool hotReload = true;               // watch the project and reload scripts and shaders when files change

    uint64_t setFrame = 0;  // apply a registered parameter before this simulation tick
    std::string setKey, setJson;
    gpu::PixelRequest pixel;
    std::filesystem::path stateLogFile;  // state-log=<file>: one line "<frame> <state hash>" per frame (determinism checks)
    std::filesystem::path runDir;        // run-dir=<path>: logs, crash dumps, screenshots and the control pipe go here (parallel runs of one project)

    std::string crashTest;               // crash-test=<kind>: crashes on purpose after the first frame (access-violation, abort, terminate, fatal), in every build: it checks the crash report of a packaged game
    bool packaged = false;               // a packaged game: files come from data/game.pak, writes go to run-dir (the user's data directory)

    std::filesystem::path novaDir() const { return runDir.empty() ? project / ".nova" : runDir; }
};

/// Parses the arguments after "run": a project directory followed by key=value options. Reads <project>/nova.json when it
/// exists; command-line options override it. Unknown or not-yet-available options fail with NV-APP-0001 and a
/// message that lists what is valid.
Result<RunOptions> parseRunOptions(const std::vector<std::string>& args);

/// Default validation mode of this build: the debug layer is on in Debug builds only.
rhi::ValidationMode defaultValidation();

}  // namespace nova::app
