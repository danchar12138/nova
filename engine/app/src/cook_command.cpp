// `nova cook <project> [asset ...]`: cooks the glTF assets of a project into <project>/.nova/cache ahead of time, using
// the same cache key as the runtime loader (GLTFLoader), so a run afterwards finds everything cooked. Assets are the
// explicit arguments, or when none are given every .gltf/.glb inside the project.
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <string>
#include <vector>

#include "nova/app/run.h"
#include "nova/asset/cook.h"
#include "nova/core/log.h"

namespace fs = std::filesystem;

namespace {
fs::path pathFromUtf8(const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); }
std::string pathToUtf8(const fs::path& p) { const auto u = p.generic_u8string(); return std::string(u.begin(), u.end()); }
}  // namespace

namespace nova::app {
namespace {

fs::path resolveAsset(const std::string& spec, const fs::path& project) {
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
        const fs::path source = resolveAsset(spec, project);
        std::string entry = "{\"source\":" + quote(spec);
        if (!fs::exists(source, ec)) {
            entry += ",\"status\":\"missing\",\"hint\":\"check the project asset path\"}";
            ++failed;
        } else {
            auto result = asset::cookGltfCached(source, cacheDir, options);
            if (!result) {
                entry += ",\"status\":\"failed\",\"error\":" + quote(result.error().message) + "}";
                ++failed;
            } else {
                const auto& r = result.value().report;
                if (result.value().cached) ++cached;
                else ++cooked;
                entry += ",\"status\":" + quote(result.value().cached ? "cached" : "cooked") + ",\"meshes\":" + std::to_string(r.meshes) +
                         ",\"triangles\":" + std::to_string(r.triangles) + ",\"textures\":" + std::to_string(r.textures) +
                         ",\"bytes\":" + std::to_string(r.bytes) + ",\"findings\":[";
                for (size_t i = 0; i < r.findings.size(); ++i) {
                    const auto& f = r.findings[i];
                    ++warnings;
                    entry += (i ? "," : "") + std::string("{\"severity\":") + quote(f.severity) + ",\"code\":" + quote(f.code) +
                             ",\"where\":" + quote(f.where) + ",\"message\":" + quote(f.message) + "}";
                }
                entry += "]}";
            }
        }
        files += (files.empty() ? "" : ",") + entry;
    }
    const std::string extra = "\"cooked\":" + std::to_string(cooked) + ",\"cached\":" + std::to_string(cached) + ",\"failed\":" + std::to_string(failed) +
                              ",\"findings\":" + std::to_string(warnings) + ",\"files\":[" + files + "]";
    return failed > 0 ? finish("failed", 1, extra) : finish("ok", 0, extra);
}

}  // namespace nova::app
