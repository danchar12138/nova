// Native file-system and asset functions declared in api/asset_api.h. Every path is checked against the sandbox.

#include "../api/asset_api.h"

#include <filesystem>
#include <format>
#include <fstream>

#include "host_internal.h"
#include "nova/asset/cook.h"
#include "nova/asset/image.h"
#include "nova/core/log.h"
#include "nova/core/pak.h"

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

// The archive name of a path inside the project directory ("" when it is outside, or when no archive is mounted).
std::string pakName(const fs::path& p) {
    const HostServices* s = bindingContext().services;
    if (!s || !pak::mounted()) return {};
    std::error_code ec;
    const fs::path rel = fs::relative(p, s->projectDir, ec);
    if (ec || rel.empty() || *rel.begin() == "..") return {};
    return pak::normalize(rel.generic_string());
}

// The key of a source model in bakes.json: its path relative to the project, or "@engine/<path>" for a file of the engine repository.
std::string bakeKey(const fs::path& p, float scale) {
    const HostServices* s = bindingContext().services;
    std::error_code ec;
    fs::path rel = fs::relative(p, s->projectDir, ec);
    std::string name;
    if (!ec && !rel.empty() && *rel.begin() != "..") {
        name = rel.generic_string();
    } else {
        rel = fs::relative(p, s->engineDir, ec);
        name = "@engine/" + rel.generic_string();
    }
    return pak::normalize(name) + "|" + std::format("{}", scale);
}

fs::path resolve(const std::string& path) {
    const HostServices* s = bindingContext().services;
    // "bench:<path>" is a downloaded benchmark/sample asset (nova fetch --bench), "engine:<path>" a file of the engine repository.
    if (s && path.rfind("bench:", 0) == 0) return s->engineDir / "third_party" / "_downloads" / "bench" / pathFromUtf8(path.substr(6));
    if (s && path.rfind("engine:", 0) == 0) return s->engineDir / pathFromUtf8(path.substr(7));
    fs::path p = pathFromUtf8(path);
    if (p.is_relative() && s) p = s->projectDir / p;
    return mapUserPath(p);
}

bool canRead(const fs::path& p) {
    const HostServices* s = bindingContext().services;
    return s && (isInside(p, s->projectDir) || isInside(p, s->engineDir) || (!s->userDir.empty() && isInside(p, s->userDir)));
}

bool canWrite(const fs::path& p) {
    const HostServices* s = bindingContext().services;
    if (!s) return false;
    if (!s->userDir.empty()) return isInside(p, s->userDir);
    return isInside(p, s->projectDir / ".nova") || isInside(p, s->projectDir / "saves");
}

Error denied(const std::string& path, const char* what) {
    return makeError(err::ASSET_2, std::format("{} '{}' is outside the sandbox (allowed: the project directory, the engine library; writes: .nova/ and saves/)", what, path));
}

}  // namespace

fs::path mapUserPath(const fs::path& p) {
    const HostServices* s = bindingContext().services;
    if (!s || s->userDir.empty()) return p;
    std::error_code ec;
    const fs::path rel = fs::relative(p, s->projectDir, ec);
    if (ec || rel.empty()) return p;
    const auto first = *rel.begin();
    if (first == ".nova" || first == "saves") {
        fs::path rest;
        for (auto it = std::next(rel.begin()); it != rel.end(); ++it) rest /= *it;
        return first == "saves" ? s->userDir / "saves" / rest : s->userDir / rest;
    }
    return p;
}

Result<std::vector<uint8_t>> fsRead(const std::string& path) {
    const fs::path p = resolve(path);
    if (!canRead(p)) return denied(path, "reading");
    if (const std::string name = pakName(p); !name.empty() && pak::mounted()->exists(name)) return pak::mounted()->read(name);
    std::ifstream in(p, std::ios::binary);
    if (!in) return makeError(err::IO_1, "cannot open " + p.string());
    return std::vector<uint8_t>((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
}

bool fsExists(const std::string& path) {
    const fs::path p = resolve(path);
    std::error_code ec;
    if (!canRead(p)) return false;
    if (const std::string name = pakName(p); !name.empty() && (pak::mounted()->exists(name) || !pak::mounted()->list(name).empty())) return true;
    return fs::exists(p, ec);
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
    if (const std::string name = pakName(p); !name.empty()) {
        names = pak::mounted()->list(name);
        if (!names.empty()) return names;
    }
    for (const auto& entry : fs::directory_iterator(p, ec)) {
        names.push_back(entry.path().filename().generic_string() + (entry.is_directory() ? "/" : ""));
    }
    if (ec) return makeError(err::IO_1, "cannot list " + p.string() + ": " + ec.message());
    return names;
}

Result<ImageData> imageDecode(const std::string& path) {
    const fs::path p = resolve(path);
    if (!canRead(p)) return denied(path, "reading");
    Result<asset::DecodedImage> decoded = [&]() -> Result<asset::DecodedImage> {
        if (const std::string name = pakName(p); !name.empty() && pak::mounted()->exists(name)) {
            auto bytes = pak::mounted()->read(name);
            if (!bytes) return bytes.error();
            return asset::decodeImageMemory(bytes.value(), p.filename().string());
        }
        return asset::decodeImageFile(p);
    }();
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
    const fs::path cacheDir = (s->userDir.empty() ? s->projectDir / ".nova" : s->userDir) / "cache";
    if (pak::mounted()) {
        // A packaged game ships its models already baked: bakes.json maps "<source path>|<scale>" to the baked file inside the archive.
        auto text = pak::mounted()->read("bakes.json");
        if (text) {
            const std::string body(text.value().begin(), text.value().end());
            const std::string key = "\"" + bakeKey(p, options.scale) + "\":\"";
            const size_t at = body.find(key);
            if (at != std::string::npos) {
                const size_t from = at + key.size();
                return (s->projectDir / body.substr(from, body.find('"', from) - from)).generic_string();
            }
        }
        return makeError(err::ASSET_1, "the packaged game has no baked version of " + path + " (archive key \"" + bakeKey(p, options.scale) + "\"; nova package bakes the models the recording run loads)");
    }
    const fs::path out = cacheDir / (p.stem().string() + "-" + asset::hashSourceFiles(p, options) + ".nbake");
    std::error_code ec;
    // nova package runs the game once with NOVA_RECORD_BAKES set: every model the game cooks is listed there and shipped baked.
    auto record = [&] {
        if (const char* file = std::getenv("NOVA_RECORD_BAKES"); file && *file) {
            std::ofstream list(file, std::ios::app);
            list << bakeKey(p, options.scale) << "\t" << out.generic_string() << "\n";
        }
    };
    if (fs::exists(out, ec)) {
        record();
        return out.generic_string();
    }
    auto report = asset::cookGltf(p, out, options);
    if (!report) return report.error();
    record();
    for (const asset::CookFinding& f : report.value().findings) {
        log::write(log::Level::Warn, "asset", &err::ASSET_4, std::format("{} [{}] {}: {}", p.filename().string(), f.code, f.where, f.message));
    }
    return out.generic_string();
}

}  // namespace nova::script::api
