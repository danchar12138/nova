// `nova cook <project> [asset ...]`: cooks the glTF assets of a project into <project>/.nova/cache ahead of time, using the same
// cache key as the runtime loader (GLTFLoader), so a run afterwards finds everything cooked. Assets are the explicit arguments,
// or when none are given every .gltf/.glb inside the project plus the "bench:" / "engine:" assets its TypeScript sources name.
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <regex>
#include <sstream>
#include <string>
#include <vector>

#include "nova/app/run.h"
#include "nova/asset/cook.h"
#include "nova/core/log.h"
#include "nova/platform/system.h"

namespace fs = std::filesystem;

namespace {
fs::path pathFromUtf8(const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); }
std::string pathToUtf8(const fs::path& p) { const auto u = p.generic_u8string(); return std::string(u.begin(), u.end()); }
}  // namespace

namespace nova::app {
namespace {

fs::path engineRootOf() {
    std::error_code ec;
    fs::path dir = platform::exeDir();
    for (int i = 0; i < 6 && !dir.empty(); ++i) {
        if (fs::exists(dir / "lib" / "nova" / "index.ts", ec)) return dir;
        dir = dir.parent_path();
    }
    return {};
}

fs::path resolveAsset(const std::string& spec, const fs::path& project, const fs::path& engineRoot) {
    if (spec.rfind("bench:", 0) == 0) return engineRoot / "third_party" / "_downloads" / "bench" / spec.substr(6);
    if (spec.rfind("engine:", 0) == 0) return engineRoot / spec.substr(7);
    fs::path p = pathFromUtf8(spec);
    return p.is_absolute() ? p : project / p;
}

bool isGltf(const fs::path& p) {
    std::string ext = p.extension().string();
    std::transform(ext.begin(), ext.end(), ext.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return ext == ".gltf" || ext == ".glb";
}

void collectProjectAssets(const fs::path& project, std::vector<std::string>& specs) {
    std::error_code ec;
    for (fs::recursive_directory_iterator it(project, fs::directory_options::skip_permission_denied, ec), end; !ec && it != end; it.increment(ec)) {
        const std::string name = it->path().filename().string();
        if (it->is_directory(ec) && (name.empty() || name[0] == '.' || name == "node_modules")) {
            it.disable_recursion_pending();
            continue;
        }
        if (it->is_regular_file(ec) && isGltf(it->path())) specs.push_back(pathToUtf8(it->path()));
        if (it->is_regular_file(ec) && it->path().extension() == ".ts") {
            std::ifstream in(it->path(), std::ios::binary);
            std::stringstream buffer;
            buffer << in.rdbuf();
            const std::string text = buffer.str();
            static const std::regex pattern(R"(["'`]((?:bench|engine):[^"'`]+\.(?:gltf|glb))["'`])", std::regex::icase);
            for (std::sregex_iterator m(text.begin(), text.end(), pattern), last; m != last; ++m) specs.push_back((*m)[1].str());
        }
    }
}

std::string quote(const std::string& s) { return "\"" + log::jsonEscape(s) + "\""; }

}  // namespace

int runCook(const std::vector<std::string>& args) {
    const auto started = std::chrono::steady_clock::now();
    auto finish = [&](const char* result, int exitCode, const std::string& extra) {
        const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
        std::printf("{\"nova\":\"cook\",\"result\":\"%s\",\"exit\":%d,\"ms\":%.1f%s%s}\n", result, exitCode, ms, extra.empty() ? "" : ",", extra.c_str());
        std::fflush(stdout);
        return exitCode;
    };
    if (args.empty()) return finish("usage-error", 5, "\"message\":\"usage: nova cook <project> [asset ...] [scale=<factor>] [compress=0]\"");

    const fs::path project = fs::absolute(pathFromUtf8(args[0]));
    std::error_code ec;
    if (!fs::is_directory(project, ec)) return finish("usage-error", 5, "\"message\":" + quote("not a directory: " + project.string()));
    const fs::path engineRoot = engineRootOf();

    asset::CookOptions options;
    options.compressTextures = asset::projectCompressTextures(project);
    std::vector<std::string> specs;
    for (size_t i = 1; i < args.size(); ++i) {
        if (args[i].rfind("scale=", 0) == 0) options.scale = std::stof(args[i].substr(6));
        else if (args[i].rfind("compress=", 0) == 0) options.compressTextures = args[i].substr(9) != "0" && args[i].substr(9) != "off" && args[i].substr(9) != "false";
        else specs.push_back(args[i]);
    }
    if (specs.empty()) collectProjectAssets(project, specs);
    std::sort(specs.begin(), specs.end());
    specs.erase(std::unique(specs.begin(), specs.end()), specs.end());

    const fs::path cacheDir = project / ".nova" / "cache";
    int cooked = 0, cached = 0, failed = 0, warnings = 0;
    std::string files;
    for (const std::string& spec : specs) {
        const fs::path source = resolveAsset(spec, project, engineRoot);
        std::string entry = "{\"source\":" + quote(spec);
        if (!fs::exists(source, ec)) {
            entry += ",\"status\":\"missing\",\"hint\":\"run `nova fetch --bench` for bench: assets\"}";
            ++failed;
        } else {
            const fs::path out = cacheDir / (source.stem().string() + "-" + asset::hashSourceFiles(source, options) + ".nbake");
            if (fs::exists(out, ec)) {
                entry += ",\"status\":\"cached\"}";
                ++cached;
            } else {
                auto report = asset::cookGltf(source, out, options);
                if (!report) {
                    entry += ",\"status\":\"failed\",\"error\":" + quote(report.error().message) + "}";
                    ++failed;
                } else {
                    const auto& r = report.value();
                    int errorsHere = 0;
                    entry += ",\"status\":\"cooked\",\"meshes\":" + std::to_string(r.meshes) + ",\"triangles\":" + std::to_string(r.triangles) +
                             ",\"textures\":" + std::to_string(r.textures) + ",\"bytes\":" + std::to_string(r.bytes) + ",\"findings\":[";
                    for (size_t i = 0; i < r.findings.size(); ++i) {
                        const auto& f = r.findings[i];
                        if (f.severity == "error") ++errorsHere;
                        ++warnings;
                        entry += (i ? "," : "") + std::string("{\"severity\":") + quote(f.severity) + ",\"code\":" + quote(f.code) +
                                 ",\"where\":" + quote(f.where) + ",\"message\":" + quote(f.message) + "}";
                    }
                    entry += "]}";
                    (void)errorsHere;
                    ++cooked;
                }
            }
        }
        files += (files.empty() ? "" : ",") + entry;
    }
    const std::string extra = "\"cooked\":" + std::to_string(cooked) + ",\"cached\":" + std::to_string(cached) + ",\"failed\":" + std::to_string(failed) +
                              ",\"findings\":" + std::to_string(warnings) + ",\"files\":[" + files + "]";
    return failed > 0 ? finish("failed", 1, extra) : finish("ok", 0, extra);
}

}  // namespace nova::app
