#include "nova/app/options.h"

#include <algorithm>
#include <charconv>
#include <cstdlib>
#include <fstream>
#include <nlohmann/json.hpp>
#include <sstream>

#include "nova/core/pak.h"
#include "nova/platform/adapter.h"

namespace nova::app {
namespace {

const char* kValidKeys =
#define NOVA_RUN_OPTION(name, domain) name "=" domain " "
#include "run_options.def"
#undef NOVA_RUN_OPTION
    ;

bool parseUpscaler(const std::string& v, UpscalerMode& out) {
    if (v == "auto") out = UpscalerMode::Auto;
    else if (v == "dlss") out = UpscalerMode::Dlss;
    else if (v == "fsr") out = UpscalerMode::Fsr;
    else if (v == "taa") out = UpscalerMode::Taa;
    else if (v == "off") out = UpscalerMode::Off;
    else return false;
    return true;
}
bool parseHdr(const std::string& value, HdrMode& out) {
    if (value == "auto")
        out = HdrMode::Auto;
    else if (value == "on")
        out = HdrMode::On;
    else if (value == "off")
        out = HdrMode::Off;
    else if (value == "pq")
        out = HdrMode::Pq;
    else
        return false;
    return true;
}

bool validNits(bool paper, double nits) {
    return paper ? nits >= 20 && nits <= 1000 : nits >= 80 && nits <= 10000;
}

bool parseQuality(const std::string& v) {
    return v == "dlaa" || v == "quality" || v == "balanced" || v == "performance" || v == "ultra";
}
bool parseFrameGeneration(const std::string& v, uint32_t& out) {
    if (v == "off" || v == "1x") out = 1;
    else if (v == "2x") out = 2;
    else if (v == "3x") out = 3;
    else if (v == "4x") out = 4;
    else return false;
    return true;
}

Error usage(const std::string& message) {
    return makeError(err::APP_1, message + ". Valid options: " + kValidKeys);
}

bool parseUint(const std::string& text, uint64_t& out) {
    auto [end, ec] = std::from_chars(text.data(), text.data() + text.size(), out);
    return ec == std::errc() && end == text.data() + text.size() && !text.empty();
}

bool parseBool(const std::string& text, bool& out) {
    if (text == "1" || text == "on" || text == "true") { out = true; return true; }
    if (text == "0" || text == "off" || text == "false") { out = false; return true; }
    return false;
}

Result<void> parseResolution(const std::string& text, uint32_t& w, uint32_t& h) {
    size_t x = text.find('x');
    uint64_t a = 0, b = 0;
    if (x == std::string::npos || !parseUint(text.substr(0, x), a) || !parseUint(text.substr(x + 1), b) || a == 0 ||
        b == 0 || a > 16384 || b > 16384) {
        return usage("res must look like 1920x1080, got '" + text + "'");
    }
    w = static_cast<uint32_t>(a);
    h = static_cast<uint32_t>(b);
    return {};
}

Result<void> parseWindowMode(const std::string& text, platform::WindowMode& mode) {
    if (text == "windowed") mode = platform::WindowMode::Windowed;
    else if (text == "borderless") mode = platform::WindowMode::Borderless;
    else if (text == "fullscreen") mode = platform::WindowMode::Fullscreen;
    else return usage("window must be windowed, borderless or fullscreen, got '" + text + "'");
    return {};
}

Result<void> parseClear(const std::string& text, std::array<float, 4>& color) {
    // "r,g,b" or "r,g,b,a", each a float
    std::stringstream stream(text);
    std::string part;
    std::array<float, 4> parsed = {0, 0, 0, 1};
    int n = 0;
    while (std::getline(stream, part, ',')) {
        if (n >= 4) return usage("clear takes 3 or 4 comma-separated numbers");
        try {
            parsed[n++] = std::stof(part);
        } catch (...) {  // std::stof throws; this is the boundary to the standard library
            return usage("clear must be numbers like 0.2,0.4,0.8, got '" + text + "'");
        }
    }
    if (n < 3) return usage("clear takes 3 or 4 comma-separated numbers");
    color = parsed;
    return {};
}

// nlohmann::json throws on type mismatches; this function is the only place that touches it, so exceptions stop here.
Result<void> loadProjectFile(const std::filesystem::path& file, RunOptions& options) {
    std::string text;
    if (pak::Pak* archive = pak::mounted()) {
        // A packaged game reads its nova.json from the archive.
        auto bytes = archive->read("nova.json");
        if (!bytes) return makeError(err::APP_2, "the game archive has no nova.json");
        text.assign(bytes.value().begin(), bytes.value().end());
    } else {
        std::ifstream in(file, std::ios::binary);
        if (!in) {
            return makeError(err::APP_2, "cannot read " + file.string());
        }
        std::stringstream buffer;
        buffer << in.rdbuf();
        text = buffer.str();
    }
    nlohmann::json doc = nlohmann::json::parse(text, nullptr, /*allow_exceptions=*/false);
    if (doc.is_discarded() || !doc.is_object()) {
        return makeError(err::APP_2, file.string() + " is not a valid JSON object");
    }
    try {
        options.projectName = doc.value("name", options.projectName);
        options.entry = doc.value("entry", options.entry);
        if (doc.contains("entry"))
            options.entrySource = "nova.json";
        if (pak::mounted()) {
            const auto graphics = doc.value("graphics", nlohmann::json::object());
            const auto pkg = doc.value("package", nlohmann::json::object());
            if (graphics.contains("modes")) {
                options.packageModes = graphics.at("modes").get<std::vector<std::string>>();
                if (options.packageModes.empty())
                    return makeError(err::APP_2, "empty graphics.modes");
            }
            if (pkg.contains("runtime")) {
                const auto backends = pkg.at("runtime").get<std::vector<std::string>>();
                options.packageDlss = std::ranges::find(backends, "streamline") != backends.end();
                options.packageFsr = std::ranges::find(backends, "fsr") != backends.end();
            }
        }
        if (doc.contains("window")) {
            const auto& w = doc["window"];
            options.width = w.value("width", options.width);
            options.height = w.value("height", options.height);
            if (w.contains("mode")) {
                if (auto r = parseWindowMode(w["mode"].get<std::string>(), options.window); !r) return r;
            }
        }
        if (doc.contains("render")) {
            const auto& r = doc["render"];
            options.vsync = r.value("vsync", options.vsync);
            if (r.contains("upscaler") && !parseUpscaler(r["upscaler"].get<std::string>(), options.upscaler)) {
                return makeError(err::APP_2, "render.upscaler in nova.json must be auto, dlss, fsr, taa or off");
            }
            if (r.contains("preset"))
                return makeError(err::APP_2, "render.preset was removed; configure render parameters explicitly");
            if (r.contains("quality")) {
                options.quality = r["quality"].get<std::string>();
                if (!parseQuality(options.quality)) return makeError(err::APP_2, "render.quality in nova.json must be dlaa, quality, balanced, performance or ultra");
            }
            if (r.contains("frameGeneration") && !parseFrameGeneration(r["frameGeneration"].get<std::string>(), options.frameGeneration)) {
                return makeError(err::APP_2, "render.frameGeneration in nova.json must be off, 2x, 3x or 4x");
            }
            if (r.contains("mode")) {
                const auto& v = r["mode"];
                if (v != "raster" && v != "reference" && v != "pt" && v != "hybrid") return makeError(err::APP_2, "render.mode must be raster, reference, pt or hybrid");
                options.renderMode = v.get<std::string>();
            }
            options.spp = r.value("spp", options.spp);
            options.spf = r.value("spf", options.spf);
            options.renderSection = r.dump();
            if (r.contains("denoiser")) {
                const auto& v = r["denoiser"];
                if (v != "auto" && v != "rr" && v != "nrd") return makeError(err::APP_2, "render.denoiser must be auto, rr or nrd");
                options.denoiser = v.get<std::string>();
            }
            if (r.contains("reflex")) {
                const auto& v = r["reflex"];
                if (!v.is_boolean() && v != "on" && v != "off") return makeError(err::APP_2, "render.reflex must be boolean, on or off");
                options.reflex = v == true || v == "on";
                options.reflexExplicit = true;
            }
            if (r.contains("hdr") && !parseHdr(r["hdr"].get<std::string>(), options.hdr))
                return makeError(err::APP_2, "render.hdr must be auto, on, pq or off");
            if (r.contains("paperWhiteNits") && !validNits(true, r["paperWhiteNits"].get<double>()))
                return makeError(err::APP_2, "render.paperWhiteNits must be 20..1000 nits");
            if (r.contains("peakNits") && r["peakNits"] != "auto" && !validNits(false, r["peakNits"].get<double>()))
                return makeError(err::APP_2, "render.peakNits must be auto or 80..10000 nits");
        }
        if (doc.contains("debug") && doc["debug"].contains("clearColor")) {
            const auto& c = doc["debug"]["clearColor"];
            if (!c.is_array() || c.size() < 3 || c.size() > 4) {
                return makeError(err::APP_2, "debug.clearColor in nova.json must be an array of 3 or 4 numbers");
            }
            for (size_t i = 0; i < c.size(); ++i) options.clearColor[i] = c[i].get<float>();
        }
    } catch (const nlohmann::json::exception& e) {
        return makeError(err::APP_2, file.string() + ": " + e.what());
    }
    return {};
}

}  // namespace

rhi::ValidationMode defaultValidation() {
#if defined(NOVA_CONFIG_DEBUG)
    return rhi::ValidationMode::Layer;
#else
    return rhi::ValidationMode::Off;
#endif
}

Result<RunOptions> parseRunOptions(const std::vector<std::string>& args) {
    RunOptions options;
    options.validation = defaultValidation();
    if (args.empty() || args[0].find('=') != std::string::npos) {
        return usage("`nova run` needs a project directory as its first argument");
    }
    std::error_code ec;
    options.project = std::filesystem::absolute(args[0], ec).lexically_normal();
    if (!std::filesystem::is_directory(options.project, ec)) {
        return makeError(err::APP_2, "project directory does not exist: " + options.project.string());
    }
    options.projectName = options.project.filename().string();
    if (pak::mounted() || std::filesystem::exists(options.project / "nova.json")) {
        if (auto r = loadProjectFile(options.project / "nova.json", options); !r) return r.error();
    }
    if (pak::mounted()) {
        // A packaged game writes logs, caches, crash reports and saves to the user's data directory, never next to the executable.
        options.packaged = true;
        const char* local = std::getenv("LOCALAPPDATA");
        options.runDir = (local && *local ? std::filesystem::path(local) : std::filesystem::temp_directory_path()) / options.projectName;
        options.hotReload = false;
    }

    for (size_t i = 1; i < args.size(); ++i) {
        const std::string& arg = args[i];
        size_t eq = arg.find('=');
        if (eq == std::string::npos) {
            return usage("option '" + arg + "' is not in key=value form");
        }
        std::string key = arg.substr(0, eq), value = arg.substr(eq + 1);
        if (value.empty() && (key == "input" || key == "record-input" || key == "state-log" || key == "run-dir"))
            return usage(key + " requires a path");
        uint64_t number = 0;
        bool flag = false;
        if (key == "autoshot") {
            if (!parseUint(value, number) || number == 0) return usage("autoshot must be a frame number >= 1");
            options.autoshot = number;
        } else if (key == "frames") {
            if (!parseUint(value, number) || number == 0) return usage("frames must be a number >= 1");
            options.frames = number;
        } else if (key == "headless") {
            if (!parseBool(value, flag)) return usage("headless must be 0 or 1");
            options.headless = flag;
        } else if (key == "adapter") {
            if (auto r = platform::parseAdapterRequest(value); !r) return r.error();
            options.adapter = value;
        } else if (key == "res") {
            if (auto r = parseResolution(value, options.width, options.height); !r) return r.error();
        } else if (key == "window") {
            if (auto r = parseWindowMode(value, options.window); !r) return r.error();
        } else if (key == "validation") {
            options.validationExplicit = true;
            if (value == "0" || value == "off") options.validation = rhi::ValidationMode::Off;
            else if (value == "1" || value == "on") options.validation = rhi::ValidationMode::Layer;
            else if (value == "gbv") options.validation = rhi::ValidationMode::GpuBased;
            else return usage("validation must be 0, 1 or gbv");
        } else if (key == "hdr") {
            if (!parseHdr(value, options.hdr))
                return usage("hdr must be auto, on, pq or off");
        } else if (key == "upscaler") {
            if (!parseUpscaler(value, options.upscaler)) return usage("upscaler must be auto, dlss, fsr, taa or off");
        } else if (key == "quality") {
            if (!parseQuality(value)) return usage("quality must be dlaa, quality, balanced, performance or ultra");
            options.quality = value;
        } else if (key == "framegen") {
            if (!parseFrameGeneration(value, options.frameGeneration)) return usage("framegen must be off, 2x, 3x or 4x");
        } else if (key == "view") {
            if (value.empty()) return usage("view needs a name");
            options.view = value;
        } else if (key == "mode") {
            if (value != "raster" && value != "reference" && value != "pt" && value != "hybrid") return usage("mode must be raster, reference, pt or hybrid");
            options.renderMode = value;
        } else if (key == "debug") {
            options.debugView = value;
        } else if (key == "tonemap") {
            if (value != "aces" && value != "aces2" && value != "reinhard" && value != "cineon" && value != "agx" &&
                value != "neutral" && value != "linear" && value != "none")
                return usage("tonemap must be aces, aces2, reinhard, cineon, agx, neutral, linear or none");
            options.toneMapping = value;
        } else if (key == "paper-white" || key == "peak-nits") {
            double nits = 0;
            const bool paper = key == "paper-white";
            const auto [end, status] = std::from_chars(value.data(), value.data() + value.size(), nits);
            if (status != std::errc() || end != value.data() + value.size() || !validNits(paper, nits))
                return usage(paper ? "paper-white must be 20..1000 nits" : "peak-nits must be 80..10000 nits");
            (paper ? options.paperWhiteNits : options.peakNits) = nits;
        } else if (key == "gi") {
            if (value != "on" && value != "off") return usage("gi must be on or off");
            options.giMode = value;
        } else if (key == "denoiser") {
            if (value != "auto" && value != "rr" && value != "nrd") return usage("denoiser must be auto, rr or nrd");
            options.denoiser = value;
        } else if (key == "spp" || key == "spf") {
            uint64_t n = 0;
            if (!parseUint(value, n) || n > 1000000ull)
                return usage(key + " must be an integer in 0..1000000 (0 selects automatic sampling)");
            (key == "spp" ? options.spp : options.spf) = static_cast<uint32_t>(n);
        } else if (key == "reflex") {
            if (value != "on" && value != "off") return usage("reflex must be on or off");
            options.reflex = value == "on";
            options.reflexExplicit = true;
        } else if (key == "vsync") {
            if (!parseBool(value, flag)) return usage("vsync must be 0 or 1");
            options.vsync = flag;
        } else if (key == "inject") {
#if defined(NOVA_CONFIG_DEBUG) || defined(NOVA_CONFIG_DEV)
            options.inject = value;
#else
            return usage("inject is only available in Debug and Dev builds");
#endif
        } else if (key == "crash-test") {
            if (value != "access-violation" && value != "abort" && value != "terminate" && value != "assert" && value != "fatal") return usage("crash-test must be access-violation, abort, terminate, assert or fatal");
            options.crashTest = value;
        } else if (key == "inspect") {
#if defined(NOVA_CONFIG_SHIPPING)
            return usage("inspect is not available in Shipping builds");
#endif
            if (!parseUint(value, number) || number < 1024 || number > 65535) return usage("inspect must be a TCP port between 1024 and 65535");
            options.inspectPort = static_cast<int>(number);
        } else if (key == "fps") {
            if (!parseUint(value, number) || number > 1000) return usage("fps must be a number between 0 (uncapped) and 1000");
            options.fps = static_cast<uint32_t>(number);
        } else if (key == "entry") {
            if (value.empty()) return usage("entry must be a script path relative to the project");
            if (options.entrySource != "override")
                options.configuredEntry = options.entry;
            options.entrySource = "override";
            options.entry = value;
        } else if (key == "ctl") {
#if defined(NOVA_CONFIG_SHIPPING)
            return usage("ctl is not available in Shipping builds");
#endif
            if (!parseBool(value, flag)) return usage("ctl must be 0 or 1");
            options.ctlEnabled = flag;
        } else if (key == "deterministic") {
            if (!parseBool(value, flag)) return usage("deterministic must be 0 or 1");
            options.deterministic = flag;
        } else if (key == "seed") {
            if (!parseUint(value, number)) return usage("seed must be a non-negative integer");
            options.seed = number;
            options.seedSet = true;
        } else if (key == "speed") {
            if (value == "max") {
                options.speedMax = true;
            } else {
                double v = 0;
                auto [end, ec2] = std::from_chars(value.data(), value.data() + value.size(), v);
                if (ec2 != std::errc() || end != value.data() + value.size() || v <= 0 || v > 1000) {
                    return usage("speed must be max or a number between 0 and 1000");
                }
                options.speed = v;
            }
        } else if (key == "input") {
            options.inputFile = value;
        } else if (key == "run-dir") {
            options.runDir = std::filesystem::absolute(value);
        } else if (key == "sim") {
            if (!parseBool(value, flag)) return usage("sim must be 0 or 1");
            options.simRun = flag;
        } else if (key == "state-log") {
            options.stateLogFile = std::filesystem::absolute(value);
        } else if (key == "record-input") {
            options.recordInputFile = value;
        } else if (key == "shots-dir") {
            if (value.empty())
                return usage("shots-dir requires a directory for shots=start:end:every");
            options.shotsDir = (options.project / value).lexically_normal();
        } else if (key == "shots") {
            // start:end:every, all simulation frames
            uint64_t a = 0, b = 0, c = 0;
            size_t p1 = value.find(':'), p2 = p1 == std::string::npos ? p1 : value.find(':', p1 + 1);
            if (p2 == std::string::npos || !parseUint(value.substr(0, p1), a) ||
                !parseUint(value.substr(p1 + 1, p2 - p1 - 1), b) || !parseUint(value.substr(p2 + 1), c) || a == 0 ||
                c == 0 || b < a) {
                return usage("shots must look like start:end:every (start and every >= 1, end >= start), got '" +
                             value + "'");
            }
            options.hasShots = true;
            options.shotsStart = a;
            options.shotsEnd = b;
            options.shotsEvery = c;
        } else if (key == "engine-cache") {
            if (!parseBool(value, flag))
                return usage("engine-cache must be 0 (project only) or 1 (reuse engine shaders)");
            options.engineCache = flag;
        } else if (key == "hot") {
            if (!parseBool(value, flag)) return usage("hot must be 0 or 1");
            options.hotReload = flag;
        } else if (key == "clear") {
            if (auto r = parseClear(value, options.clearColor); !r) return r.error();
        } else {
            return usage("unknown option '" + key + "'");
        }
    }
    for (std::filesystem::path* f : {&options.inputFile, &options.recordInputFile}) {
        if (!f->empty() && f->is_relative()) *f = std::filesystem::absolute(options.project / *f, ec).lexically_normal();
    }
    if (!options.shotsDir.empty() && !options.hasShots)
        return usage("shots-dir requires shots=start:end:every");
    if (options.hasShots && options.autoshot >= options.shotsStart && options.autoshot <= options.shotsEnd &&
        (options.autoshot - options.shotsStart) % options.shotsEvery == 0)
        return usage("autoshot overlaps a requested shots frame; use the frame from shots");
    if (options.autoshot != 0 && options.frames != 0 && options.frames < options.autoshot) {
        return usage("frames must be >= autoshot");
    }
    if (!options.packageModes.empty() &&
        std::ranges::find(options.packageModes, options.renderMode) == options.packageModes.end()) {
        return usage("mode=" + options.renderMode + " was not shipped; check graphics.modes");
    }
    if (!options.packageDlss && (options.upscaler == UpscalerMode::Dlss || options.frameGeneration > 1 ||
                                 options.reflex || options.denoiser == "rr")) {
        return usage("Streamline was not shipped; check package.runtime");
    }
    if (!options.packageFsr && options.upscaler == UpscalerMode::Fsr) {
        return usage("FSR was not shipped; check package.runtime");
    }
    if (options.frameGeneration > 1 && options.reflexExplicit && !options.reflex) {
        return usage("frame generation requires Reflex; remove reflex=off or explicitly disable frame generation");
    }
    return options;
}

}  // namespace nova::app
