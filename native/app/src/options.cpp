#include "nova/app/options.h"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstdlib>
#include <format>
#include <fstream>
#include <nlohmann/json.hpp>
#include <sstream>

#include "nova/core/pak.h"
#include "nova/platform/adapter.h"

namespace nova::app {
namespace {

const char* kValidKeys =
#define NOVA_RUN_OPTION(id, name, domain) name "=" domain " "
#include "run_options.def"
#undef NOVA_RUN_OPTION
    ;

enum class Option {
#define NOVA_RUN_OPTION(id, name, domain) id,
#include "run_options.def"
#undef NOVA_RUN_OPTION
};
struct Binding {
    Option id;
    std::string_view name, domain;
};
constexpr Binding bindings[] = {
#define NOVA_RUN_OPTION(id, name, domain) {Option::id, name, domain},
#include "run_options.def"
#undef NOVA_RUN_OPTION
};

bool accepts(std::string_view domain, std::string_view value) {
    while (true) {
        const auto end = domain.find('|');
        if (domain.substr(0, end) == value)
            return true;
        if (end == std::string_view::npos)
            return false;
        domain.remove_prefix(end + 1);
    }
}

template <class T>
bool bounded(std::string_view domain, std::string_view value, T& out) {
    auto read = [](std::string_view text, T& number) {
        const auto [end, ec] = std::from_chars(text.data(), text.data() + text.size(), number);
        return ec == std::errc() && end == text.data() + text.size();
    };
    const auto range = domain.substr(domain.find(':') + 1);
    const auto split = range.find("..");
    T lower{}, upper{};
    return split != std::string_view::npos && read(value, out) && read(range.substr(0, split), lower) && out >= lower &&
           (split + 2 == range.size() || (read(range.substr(split + 2), upper) && out <= upper));
}

const Binding& binding(Option option) {
    return bindings[static_cast<size_t>(option)];
}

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

bool parseFrameGeneration(const std::string& v, uint32_t& out) {
    if (!accepts(binding(Option::Framegen).domain, v))
        return false;
    out = v == "off" ? 1u : static_cast<uint32_t>(v.front() - '0');
    return true;
}

Error usage(const std::string& message) {
    return makeError(err::APP_1, message + ". Valid options: " + kValidKeys);
}

bool parseUint(const std::string& text, uint64_t& out) {
    auto [end, ec] = std::from_chars(text.data(), text.data() + text.size(), out);
    return ec == std::errc() && end == text.data() + text.size() && !text.empty();
}

const nlohmann::json& projectFields() {
    static const auto fields = nlohmann::json::parse(
#include "project_options.def"
    );
    return fields;
}

bool validDimension(const char* axis, uint64_t value) {
    const auto& rule = projectFields().at("window").at(axis);
    return value >= rule.at("min").get<uint64_t>() && value <= rule.at("max").get<uint64_t>();
}

Result<void> parseResolution(const std::string& text, uint32_t& w, uint32_t& h) {
    size_t x = text.find('x');
    uint64_t a = 0, b = 0;
    if (x == std::string::npos || !parseUint(text.substr(0, x), a) || !parseUint(text.substr(x + 1), b) ||
        !validDimension("width", a) || !validDimension("height", b)) {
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

// Convert typed project values to the same bindings as CLI overrides. Keep script-owned render keys intact.
struct ProjectOption {
    std::string field, argument;
};

Result<void> projectOptions(const nlohmann::json& doc, RunOptions& options, std::vector<ProjectOption>& defaults) {
    for (const auto& [section, fields] : projectFields().items()) {
        if (!doc.contains(section))
            continue;
        const auto& object = doc.at(section);
        if (!object.is_object())
            return makeError(err::APP_2, section + " must be an object");
        for (const auto& [key, value] : object.items()) {
            const auto field = section + "." + key;
            if (!fields.contains(key)) {
                if (section == "render")
                    continue;
                return makeError(err::APP_2, "unknown field " + field + "; see nova api nova.json." + section);
            }
            const auto& rule = fields.at(key);
            if (rule.contains("removed"))
                return makeError(err::APP_2, field + " was removed; " + rule.at("removed").get<std::string>());
            if (rule.contains("literal") && value == rule.at("literal"))
                continue;
            if (!rule.contains("run") && section == "render") {
                // Validate script-owned scalars without turning them into CLI switches.
                if (rule.value("type", "") != "number" || !value.is_number() ||
                    (rule.contains("min") && value < rule.at("min")) ||
                    (rule.contains("max") && value > rule.at("max")))
                    return makeError(err::APP_2,
                                     field + " expects " + rule.dump() + "; see nova api nova.json." + field);
                continue;
            }
            if (!rule.contains("run")) {
                if (!value.is_number_unsigned() || !validDimension(key.c_str(), value.get<uint64_t>()))
                    return makeError(err::APP_2, field + " expects " + rule.dump());
                (key == "width" ? options.width : options.height) = value.get<uint32_t>();
                continue;
            }
            const auto name = rule.at("run").get<std::string>();
            const auto spec = std::ranges::find(bindings, name, &Binding::name);
            if (spec == std::end(bindings))
                return makeError(err::APP_2, "unknown run binding for " + field);
            const auto domain = spec->domain;
            std::string text;
            if (rule.value("type", "") == "boolean" || (rule.value("acceptBoolean", false) && value.is_boolean())) {
                if (!value.is_boolean())
                    return makeError(err::APP_2, field + " expects boolean");
                text = value.get<bool>() ? "on" : "off";
            } else if (domain.starts_with("uint:")     ? value.is_number_unsigned()
                       : domain.starts_with("number:") ? value.is_number()
                                                       : value.is_string()) {
                text = value.is_string() ? value.get<std::string>() : value.dump();
            } else {
                return makeError(err::APP_2,
                                 field + " expects " + std::string(domain) + "; see nova api nova.json." + field);
            }
            defaults.push_back({field, name + "=" + text});
        }
    }
    return {};
}

// nlohmann::json throws on type mismatches; this function is the only place that touches it, so exceptions stop here.
Result<void> loadProjectFile(const std::filesystem::path& file, RunOptions& options,
                             std::vector<ProjectOption>& defaults) {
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
        if (auto result = projectOptions(doc, options, defaults); !result)
            return result;
        if (doc.contains("render"))
            options.renderSection = doc.at("render").dump();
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
    std::vector<ProjectOption> defaults;
    options.projectName = options.project.filename().string();
    if (pak::mounted() || std::filesystem::exists(options.project / "nova.json")) {
        if (auto r = loadProjectFile(options.project / "nova.json", options, defaults); !r)
            return r.error();
    }
    if (pak::mounted()) {
        // A packaged game writes logs, caches, crash reports and saves to the user's data directory, never next to the executable.
        options.packaged = true;
        // Play at desktop pixel dimensions unless the project or launch arguments specify a window mode.
        options.window = platform::WindowMode::Fullscreen;
        const char* local = std::getenv("LOCALAPPDATA");
        options.runDir = (local && *local ? std::filesystem::path(local) : std::filesystem::temp_directory_path()) / options.projectName;
        options.hotReload = false;
    }

    for (size_t i = 0; i < defaults.size() + args.size() - 1; ++i) {
        const bool fromProject = i < defaults.size();
        const auto& arg = fromProject ? defaults[i].argument : args[i - defaults.size() + 1];
        size_t eq = arg.find('=');
        if (eq == std::string::npos) {
            return usage("option '" + arg + "' is not in key=value form");
        }
        std::string key = arg.substr(0, eq), value = arg.substr(eq + 1);
        const auto spec = std::ranges::find(bindings, key, &Binding::name);
        if (spec == std::end(bindings))
            return usage("unknown option '" + key + "'");
        const auto domain = spec->domain;
        const auto invalid = [&] {
            if (fromProject) {
                const auto& field = defaults[i].field;
                return makeError(err::APP_2, field + " expects " + std::string(domain) + ", got '" + value +
                                                 "'; see nova api nova.json." + field);
            }
            return usage(key + " expects " + std::string(domain) + ", got '" + value + "'");
        };
        if (value.empty())
            return invalid();
        uint64_t number = 0;
        double decimal = 0;
        if (domain.starts_with("uint:") && !bounded(domain, value, number))
            return invalid();
        if (domain.starts_with("number:") && !bounded(domain, value, decimal))
            return invalid();
        if (domain.find('|') != std::string_view::npos && spec->id != Option::Speed && !accepts(domain, value))
            return invalid();
        const bool flag = value == "1" || value == "on" || value == "true";
        switch (spec->id) {
            case Option::Autoshot: {
                options.autoshot = number;
                break;
            }
            case Option::Frames: {
                options.frames = number;
                break;
            }
            case Option::Headless: {
                options.headless = flag;
                break;
            }
            case Option::Adapter: {
                if (auto r = platform::parseAdapterRequest(value); !r)
                    return r.error();
                options.adapter = value;
                break;
            }
            case Option::Res: {
                if (auto r = parseResolution(value, options.width, options.height); !r)
                    return r.error();
                break;
            }
            case Option::Window: {
                if (auto r = parseWindowMode(value, options.window); !r)
                    return r.error();
                break;
            }
            case Option::Validation: {
                options.validationExplicit = true;
                if (value == "0" || value == "off")
                    options.validation = rhi::ValidationMode::Off;
                else if (value == "1" || value == "on")
                    options.validation = rhi::ValidationMode::Layer;
                else if (value == "gbv")
                    options.validation = rhi::ValidationMode::GpuBased;
                else
                    return usage("validation must be 0, 1 or gbv");
                break;
            }
            case Option::Hdr: {
                if (!parseHdr(value, options.hdr))
                    return usage("hdr must be auto, on, pq or off");
                break;
            }
            case Option::Upscaler: {
                if (!parseUpscaler(value, options.upscaler))
                    return usage("upscaler must be auto, dlss, fsr, taa or off");
                break;
            }
            case Option::Quality: {
                options.quality = value;
                break;
            }
            case Option::Framegen: {
                if (!parseFrameGeneration(value, options.frameGeneration))
                    return invalid();
                break;
            }
            case Option::View: {
                if (value.empty())
                    return usage("view needs a name");
                options.view = value;
                break;
            }
            case Option::Mode: {
                options.renderMode = value;
                break;
            }
            case Option::Debug: {
                options.debugView = value;
                break;
            }
            case Option::Tonemap: {
                options.toneMapping = value;
                break;
            }
            case Option::PaperWhite:
            case Option::PeakNits: {
                (spec->id == Option::PaperWhite ? options.paperWhiteNits : options.peakNits) = decimal;
                break;
            }
            case Option::Gi: {
                options.giMode = value;
                break;
            }
            case Option::Denoiser: {
                options.denoiser = value;
                break;
            }
            case Option::Spp:
            case Option::Spf: {
                (spec->id == Option::Spp ? options.spp : options.spf) = static_cast<uint32_t>(number);
                break;
            }
            case Option::Reflex: {
                options.reflex = value == "on";
                options.reflexExplicit = true;
                break;
            }
            case Option::Vsync: {
                options.vsync = flag;
                break;
            }
            case Option::Inject: {
#if defined(NOVA_CONFIG_DEBUG) || defined(NOVA_CONFIG_DEV)
            options.inject = value;
#else
            return usage("inject is only available in Debug and Dev builds");
#endif
            break;
            }
            case Option::CrashTest: {
                options.crashTest = value;
                break;
            }
            case Option::Inspect: {
#if defined(NOVA_CONFIG_SHIPPING)
            return usage("inspect is not available in Shipping builds");
#endif
            options.inspectPort = static_cast<int>(number);
            break;
            }
            case Option::Fps: {
                options.fps = static_cast<uint32_t>(number);
                break;
            }
            case Option::Entry: {
                if (value.empty())
                    return usage("entry must be a script path relative to the project");
                if (options.entrySource != "override")
                    options.configuredEntry = options.entry;
                options.entrySource = "override";
                options.entry = value;
                break;
            }
            case Option::Ctl: {
#if defined(NOVA_CONFIG_SHIPPING)
            return usage("ctl is not available in Shipping builds");
#endif
            options.ctlEnabled = flag;
            break;
            }
            case Option::Deterministic: {
                options.deterministic = flag;
                break;
            }
            case Option::Seed: {
                options.seed = number;
                options.seedSet = true;
                break;
            }
            case Option::Speed: {
                if (value == "max") {
                    options.speedMax = true;
                } else {
                    double v = 0;
                    auto [end, ec2] = std::from_chars(value.data(), value.data() + value.size(), v);
                    if (ec2 != std::errc() || end != value.data() + value.size() || !std::isfinite(v) || v <= 0 ||
                        v > 1000) {
                        return usage("speed must be max or a number between 0 and 1000");
                    }
                    options.speed = v;
                }
                break;
            }
            case Option::Input: {
                options.inputFile = value;
                break;
            }
            case Option::RunDir: {
                options.runDir = std::filesystem::absolute(value);
                break;
            }
            case Option::Sim: {
                options.simRun = flag;
                break;
            }
            case Option::Pixel: {
#if defined(NOVA_CONFIG_PROFILE) || defined(NOVA_CONFIG_SHIPPING)
                return usage("pixel needs a Dev or Debug build");
#else
                if (options.packaged || options.pixel.frame)
                    return invalid();
                std::array<uint64_t, 6> fields{};
                size_t start = 0;
                for (size_t part = 0; part < fields.size(); ++part) {
                    const auto end = value.find(':', start);
                    if ((end == std::string::npos) != (part + 1 == fields.size()) ||
                        !parseUint(value.substr(start, end - start), fields[part]) ||
                        (part >= 3 && fields[part] > UINT32_MAX))
                        return invalid();
                    start = end + 1;
                }
                if (!fields[0] || !fields[2])
                    return invalid();
                options.pixel = {fields[0],           fields[1],           fields[2],
                                 uint32_t(fields[3]), uint32_t(fields[4]), uint32_t(fields[5])};
                break;
#endif
            }
            case Option::SetAt: {
#if defined(NOVA_CONFIG_PROFILE) || defined(NOVA_CONFIG_SHIPPING)
                return usage("set-at needs a Dev or Debug build");
#else
                const auto colon = value.find(':');
                const auto equal = value.find('=');
                if (options.packaged || options.setFrame || colon == std::string::npos || equal == std::string::npos ||
                    equal <= colon + 1 || !parseUint(value.substr(0, colon), options.setFrame) || !options.setFrame)
                    return invalid();
                options.setKey = value.substr(colon + 1, equal - colon - 1);
                const auto raw = value.substr(equal + 1);
                auto parsed = nlohmann::json::parse(raw, nullptr, false);
                if (parsed.is_discarded())
                    parsed = raw;
                if (!parsed.is_number() && !parsed.is_boolean() && !parsed.is_string())
                    return invalid();
                options.setJson = parsed.dump();
                break;
#endif
            }
            case Option::StateLog: {
                options.stateLogFile = std::filesystem::absolute(value);
                break;
            }
            case Option::RecordInput: {
                options.recordInputFile = value;
                break;
            }
            case Option::ShareShots: {
                options.shareShots = flag;
                break;
            }
            case Option::Mix: {
                options.mix = flag;
                break;
            }
            case Option::ShotsDir: {
                if (value.empty())
                    return usage("shots-dir requires a directory for shots=start:end:every");
                options.shotsDir = (options.project / value).lexically_normal();
                break;
            }
            case Option::Shots: {
                options.shotsByFrame = value.ends_with(":frame");
                const auto range =
                    options.shotsByFrame ? value.substr(0, value.size() - std::string_view(":frame").size()) : value;
                uint64_t a = 0, b = 0, c = 0;
                size_t p1 = range.find(':'), p2 = p1 == std::string::npos ? p1 : range.find(':', p1 + 1);
                if (p2 == std::string::npos || !parseUint(range.substr(0, p1), a) ||
                    !parseUint(range.substr(p1 + 1, p2 - p1 - 1), b) || !parseUint(range.substr(p2 + 1), c) || a == 0 ||
                    c == 0 || b < a) {
                    return usage("shots must look like " + std::string(domain) +
                                 " (start and every >= 1, end >= start), got '" + value + "'");
                }
                options.hasShots = true;
                options.shotsStart = a;
                options.shotsEnd = b;
                options.shotsEvery = c;
                break;
            }
            case Option::EngineCache: {
                options.engineCache = flag;
                break;
            }
            case Option::Hot: {
                options.hotReload = flag;
                break;
            }
            case Option::Clear: {
                if (auto r = parseClear(value, options.clearColor); !r)
                    return r.error();
                break;
            }
        }
    }
    for (std::filesystem::path* f : {&options.inputFile, &options.recordInputFile}) {
        if (!f->empty() && f->is_relative()) *f = std::filesystem::absolute(options.project / *f, ec).lexically_normal();
    }
    if (options.frames && options.pixel.frame > options.frames)
        return usage("pixel frame must be within frames");
    if (options.frames && options.setFrame > options.frames)
        return usage("set-at frame must be within frames");
    if (options.shareShots && (options.shotsDir.empty() || !options.headless || options.shotsEvery != 1))
        return usage("share-shots=1 needs headless=1, shots-dir and shots=start:end:1");
    if (options.mix && (options.shotsDir.empty() || !options.frames || options.hotReload || options.speed != 1 ||
                        !(options.deterministic || options.seedSet || !options.inputFile.empty())))
        return usage("mix=1 needs shots-dir, frames, hot=0, speed=1|max and deterministic=1, seed or input");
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
