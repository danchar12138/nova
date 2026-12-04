// Native file-system and asset functions declared in api/asset_api.h. Every path is checked against the sandbox.

#include "../api/asset_api.h"

#include <filesystem>
#include <format>
#include <fstream>

#include "host_internal.h"
#include "nova/asset/cook.h"
#include "nova/asset/image.h"
#include "nova/core/log.h"

namespace nova::script::api {
namespace {

namespace fs = std::filesystem;

fs::path pathFromUtf8(const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); }

bool isInside(const fs::path& path, const fs::path& root) {
    if (root.empty()) return false;
    std::error_code ec;
    const fs::path canonical = fs::weakly_canonical(path, ec);
    const fs::path base = fs::weakly_canonical(root, ec);
    auto it = canonical.begin();
    for (auto b = base.begin(); b != base.end(); ++b, ++it) {
        if (it == canonical.end() || *it != *b) return false;
    }
    return true;
}

fs::path resolve(const std::string& path) {
    const HostServices* s = bindingContext().services;
    // "bench:<path>" is a downloaded benchmark/sample asset (nova fetch --bench), "engine:<path>" a file of the engine repository.
    if (s && path.rfind("bench:", 0) == 0) return s->engineDir / "third_party" / "_downloads" / "bench" / pathFromUtf8(path.substr(6));
    if (s && path.rfind("engine:", 0) == 0) return s->engineDir / pathFromUtf8(path.substr(7));
    fs::path p = pathFromUtf8(path);
    if (p.is_relative() && s) p = s->projectDir / p;
    return p;
}

bool canRead(const fs::path& p) {
    const HostServices* s = bindingContext().services;
    return s && (isInside(p, s->projectDir) || isInside(p, s->engineDir));
}

bool canWrite(const fs::path& p) {
    const HostServices* s = bindingContext().services;
    return s && (isInside(p, s->projectDir / ".nova") || isInside(p, s->projectDir / "saves"));
}

Error denied(const std::string& path, const char* what) {
    return makeError(err::ASSET_2, std::format("{} '{}' is outside the sandbox (allowed: the project directory, the engine library; writes: .nova/ and saves/)", what, path));
}

}  // namespace

Result<std::vector<uint8_t>> fsRead(const std::string& path) {
    const fs::path p = resolve(path);
    if (!canRead(p)) return denied(path, "reading");
    std::ifstream in(p, std::ios::binary);
    if (!in) return makeError(err::IO_1, "cannot open " + p.string());
    return std::vector<uint8_t>((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
}

bool fsExists(const std::string& path) {
    const fs::path p = resolve(path);
    std::error_code ec;
    return canRead(p) && fs::exists(p, ec);
}

Result<void> fsWrite(const std::string& path, std::span<const uint8_t> data) {
    const fs::path p = resolve(path);
    if (!canWrite(p)) return denied(path, "writing");
    std::error_code ec;
    fs::create_directories(p.parent_path(), ec);
    std::ofstream out(p, std::ios::binary);
    if (!out) return makeError(err::IO_1, "cannot write " + p.string());
    out.write(reinterpret_cast<const char*>(data.data()), static_cast<std::streamsize>(data.size()));
    if (!out) return makeError(err::IO_1, "write failed for " + p.string());
    return {};
}

Result<std::vector<std::string>> fsList(const std::string& path) {
    const fs::path p = resolve(path);
    if (!canRead(p)) return denied(path, "listing");
    std::vector<std::string> names;
    std::error_code ec;
    for (const auto& entry : fs::directory_iterator(p, ec)) {
        names.push_back(entry.path().filename().generic_string() + (entry.is_directory() ? "/" : ""));
    }
    if (ec) return makeError(err::IO_1, "cannot list " + p.string() + ": " + ec.message());
    return names;
}

Result<ImageData> imageDecode(const std::string& path) {
    const fs::path p = resolve(path);
    if (!canRead(p)) return denied(path, "reading");
    auto decoded = asset::decodeImageFile(p);
    if (!decoded) return decoded.error();
    ImageData out;
    out.width = decoded.value().width;
    out.height = decoded.value().height;
    out.hdr = decoded.value().hdr;
    out.data = std::move(decoded.value().data);
    return out;
}

Result<std::string> assetCook(const std::string& path, double scale) {
    const HostServices* s = bindingContext().services;
    const fs::path p = resolve(path);
    if (!s || !canRead(p)) return denied(path, "reading");
    asset::CookOptions options;
    options.scale = static_cast<float>(scale);
    const fs::path cacheDir = s->projectDir / ".nova" / "cache";
    const fs::path out = cacheDir / (p.stem().string() + "-" + asset::hashSourceFiles(p, options) + ".nbake");
    std::error_code ec;
    if (fs::exists(out, ec)) return out.generic_string();
    auto report = asset::cookGltf(p, out, options);
    if (!report) return report.error();
    for (const asset::CookFinding& f : report.value().findings) {
        log::write(log::Level::Warn, "asset", &err::ASSET_4, std::format("{} [{}] {}: {}", p.filename().string(), f.code, f.where, f.message));
    }
    return out.generic_string();
}

}  // namespace nova::script::api
