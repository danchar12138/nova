// Native file-system and asset functions declared in api/asset_api.h. Every path is checked against the sandbox.

#include <algorithm>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <filesystem>
#include <format>
#include <fstream>
#include <mutex>
#include <thread>

#include "../api/asset_api.h"
#include "host_internal.h"
#include "nova/asset/bcn.h"
#include "nova/asset/cook.h"
#include "nova/asset/image.h"
#include "nova/asset/texture_cook.h"
#include "nova/core/file_io.h"
#include "nova/core/image_io.h"
#include "nova/core/log.h"
#include "nova/core/pak.h"
#include "nova/core/tasks.h"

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

// Baked assets use project-relative keys. Only the packaged game mounts an archive.
std::string projectName(const fs::path& p) {
    const HostServices* s = bindingContext().services;
    if (!s)
        return {};
    std::error_code ec;
    const fs::path rel = fs::relative(p, s->projectDir, ec);
    if (ec || rel.empty() || *rel.begin() == "..") return {};
    return pak::normalize(rel.generic_string());
}

std::string pakName(const fs::path& p) {
    return pak::mounted() ? projectName(p) : std::string{};
}

std::string bakeKey(const fs::path& p, float scale, bool compress) {
    return projectName(p) + "|" + std::format("{}", scale) + (compress ? "" : "|raw");
}

fs::path resolve(const std::string& path) {
    const HostServices* s = bindingContext().services;
    fs::path p = pathFromUtf8(path);
    if (p.is_relative() && s) p = s->projectDir / p;
    return mapUserPath(p);
}

bool canRead(const fs::path& p) {
    const HostServices* s = bindingContext().services;
    return s && (isInside(p, s->projectDir) || (!s->userDir.empty() && isInside(p, s->userDir)));
}

bool canWrite(const fs::path& p) {
    const HostServices* s = bindingContext().services;
    if (!s) return false;
    if (!s->userDir.empty()) return isInside(p, s->userDir);
    return isInside(p, s->projectDir / ".nova") || isInside(p, s->projectDir / "saves");
}

Error denied(const std::string& path, const char* what) {
    return makeError(
        err::ASSET_2,
        std::format(
            "{} '{}' is outside the sandbox (allowed: the project directory and user data; writes: .nova/ and saves/)",
            what, path));
}


// ---- cooked standalone textures (imageCook) ---------------------------------------------------------------------------------

void recordBake(const std::string& key, const fs::path& path) {
    if (const char* file = std::getenv("NOVA_RECORD_BAKES"); file && *file) {
        static std::mutex mutex;
        std::lock_guard lock(mutex);
        std::ofstream list(file, std::ios::app);
        list << key << "\t" << path.generic_string() << "\n";
    }
}

bool parseUse(const std::string& use, asset::TextureUse& out) {
    if (use == "color") out = asset::TextureUse::Color;
    else if (use == "data") out = asset::TextureUse::Data;
    else if (use == "normal") out = asset::TextureUse::Normal;
    else if (use == "mask") out = asset::TextureUse::Mask;
    else return false;
    return true;
}

bool validFormat(const std::string& f) { return f == "auto" || f == "rgba8" || f == "bc7" || f == "bc5" || f == "bc4"; }

uint32_t formatId(const std::string& f) { return f == "bc7" ? 1 : f == "bc5" ? 2 : f == "bc4" ? 3 : 0; }
const char* formatName(uint32_t id) { return id == 1 ? "bc7" : id == 2 ? "bc5" : id == 3 ? "bc4" : "rgba8"; }

// Cache file "NTX1" | u32 width | u32 height | u32 levels | u32 srgb | u32 format id | u32 data bytes | data.
std::vector<uint8_t> serializeCooked(const CookedImage& c) {
    std::vector<uint8_t> out = {'N', 'T', 'X', '1'};
    auto put = [&](uint32_t v) { for (int i = 0; i < 4; ++i) out.push_back(static_cast<uint8_t>(v >> (8 * i))); };
    put(c.width);
    put(c.height);
    put(c.levels);
    put(c.srgb ? 1u : 0u);
    put(formatId(c.format));
    put(static_cast<uint32_t>(c.data.size()));
    out.insert(out.end(), c.data.begin(), c.data.end());
    return out;
}

bool parseCooked(const std::vector<uint8_t>& bytes, CookedImage& c) {
    if (bytes.size() < 28 || std::memcmp(bytes.data(), "NTX1", 4) != 0) return false;
    auto get = [&](size_t at) { uint32_t v = 0; for (size_t i = 0; i < 4; ++i) v |= static_cast<uint32_t>(bytes[at + i]) << (8 * i); return v; };
    c.width = get(4);
    c.height = get(8);
    c.levels = get(12);
    c.srgb = get(16) != 0;
    c.format = formatName(get(20));
    const uint32_t size = get(24);
    if (bytes.size() != 28 + static_cast<size_t>(size)) return false;
    c.data.assign(bytes.begin() + 28, bytes.end());
    return true;
}

CookedImage toCookedImage(asset::CookedTexture&& t, bool includeRgba = false) {
    CookedImage out;
    out.width = t.width;
    out.height = t.height;
    out.levels = t.levels;
    out.format = t.format;
    out.srgb = t.srgb;
    if (includeRgba || t.format != "rgba8")
        out.data = std::move(t.data);
    return out;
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
    return readWholeFile(p);
}

bool fsExists(const std::string& path) {
    const fs::path p = resolve(path);
    std::error_code ec;
    if (!canRead(p)) return false;
    if (const std::string name = pakName(p); !name.empty() && (pak::mounted()->exists(name) || !pak::mounted()->list(name).empty())) return true;
    return fs::exists(p, ec);
}

Result<void> fsWrite(const std::string& path, std::span<const uint8_t> data, bool overwrite) {
    const fs::path p = resolve(path);
    if (!canWrite(p)) return denied(path, "writing");
    std::error_code ec;
    fs::create_directories(p.parent_path(), ec);
    if (ec)
        return makeError(err::IO_1, "cannot create output directory for " + path + ": " + ec.message());
    return publishBytes(p, data, overwrite);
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

Result<std::vector<uint8_t>> imageEncodePng(std::span<const uint8_t> rgba, uint32_t width, uint32_t height,
                                            uint32_t rowPitch) {
    if (!width || !height || width * 4ull > rowPitch || (height - 1ull) * rowPitch + width * 4ull > rgba.size())
        return makeError(err::IO_1, "PNG needs RGBA8 data through the last pixel of the last row");
    return encodePng(width, height, rgba.data(), rowPitch);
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

Result<std::string> assetCook(const std::string& path, double scale, bool compress) {
    const HostServices* s = bindingContext().services;
    const fs::path p = resolve(path);
    if (!s || !canRead(p)) return denied(path, "reading");
    asset::CookOptions options;
    options.scale = static_cast<float>(scale);
    options.compressTextures = compress && asset::projectCompressTextures(s->projectDir);
    const fs::path cacheDir = (s->userDir.empty() ? s->projectDir / ".nova" : s->userDir) / "cache";
    if (pak::mounted()) {
        // A packaged game ships its models already baked: bakes.json maps "<source path>|<scale>" to the baked file inside the archive.
        auto text = pak::mounted()->read("bakes.json");
        if (text) {
            const std::string body(text.value().begin(), text.value().end());
            const std::string key = "\"" + bakeKey(p, options.scale, compress) + "\":\"";
            const size_t at = body.find(key);
            if (at != std::string::npos) {
                const size_t from = at + key.size();
                return (s->projectDir / body.substr(from, body.find('"', from) - from)).generic_string();
            }
        }
        return makeError(err::ASSET_1, "the packaged game has no baked version of " + path + " (archive key \"" + bakeKey(p, options.scale, compress) + "\"; nova package bakes the models the recording run loads)");
    }
    auto result = asset::cookGltfCached(p, cacheDir, options);
    if (!result) return result.error();
    const auto& out = result.value().path;
    // Record only validated hits and successful cooks. GLTFLoader reports findings from the same baked header.
    recordBake(bakeKey(p, options.scale, compress), out);
    return out.generic_string();
}

Result<CookedImage> imageCook(const std::string& path, const std::string& use, bool srgb, const std::string& format) {
    const HostServices* s = bindingContext().services;
    const fs::path p = resolve(path);
    if (!s || !canRead(p)) return denied(path, "reading");
    asset::TextureCookRequest request;
    if (!parseUse(use, request.use)) return makeError(err::ASSET_1, "imageCook: use must be \"color\", \"data\", \"normal\" or \"mask\"");
    if (!validFormat(format)) return makeError(err::ASSET_1, "imageCook: format must be \"auto\", \"rgba8\", \"bc7\", \"bc5\" or \"bc4\"");
    request.srgb = srgb;
    request.format = format;
    const std::string key = projectName(p) + "|tex:" + use + ":" + (srgb ? "s" : "l") + ":" + format;
    if (pak::mounted()) {
        // A packaged game ships its cooked textures: bakes.json maps the key to the cooked file inside the archive.
        if (auto text = pak::mounted()->read("bakes.json"); text) {
            const std::string body(text.value().begin(), text.value().end());
            const std::string needle = "\"" + key + "\":\"";
            if (const size_t at = body.find(needle); at != std::string::npos) {
                const size_t from = at + needle.size();
                if (auto file = pak::mounted()->read(body.substr(from, body.find('"', from) - from)); file) {
                    CookedImage cached;
                    if (parseCooked(file.value(), cached)) return cached;
                }
            }
        }
    }
    // The content hash covers the file, the request and the cook version (encoder and policy).
    std::vector<uint8_t> bytes;
    if (const std::string name = pakName(p); !name.empty() && pak::mounted()->exists(name)) {
        auto r = pak::mounted()->read(name);
        if (!r) return r.error();
        bytes = std::move(r.value());
    } else {
        auto file = readWholeFile(p);
        if (!file)
            return file.error();
        bytes = file.takeValue();
    }
    uint64_t h = 1469598103934665603ull;
    auto mix = [&](const void* data, size_t n) {
        for (size_t i = 0; i < n; ++i) {
            h ^= static_cast<const uint8_t*>(data)[i];
            h *= 1099511628211ull;
        }
    };
    mix(bytes.data(), bytes.size());
    mix(key.data(), key.size());
    const uint32_t version = asset::kTextureCookVersion;
    mix(&version, sizeof(version));
    const fs::path cacheDir = (s->userDir.empty() ? s->projectDir / ".nova" : s->userDir) / "cache";
    const fs::path out = cacheDir / (p.stem().string() + "-" + std::format("{:016x}", h) + ".nbtex");
    std::error_code ec;
    if (fs::exists(out, ec)) {
        auto cached = readWholeFile(out);
        CookedImage c;
        if (cached && parseCooked(cached.value(), c)) {
            recordBake(key, out);
            return c;
        }
    }
    auto decoded = asset::decodeImageMemory(bytes, p.filename().string());
    if (!decoded) return decoded.error();
    if (decoded.value().hdr) {
        CookedImage c;
        c.width = decoded.value().width;
        c.height = decoded.value().height;
        c.format = "rgba8";
        return c;
    }
    auto cooked = asset::cookTexture(decoded.value(), request);
    if (!cooked) return cooked.error();
    CookedImage result = toCookedImage(cooked.takeValue());
    fs::create_directories(cacheDir, ec);
    const std::vector<uint8_t> file = serializeCooked(result);
    if (auto saved = publishBytes(out, file, true); saved)
        recordBake(key, out);
    else if (std::getenv("NOVA_RECORD_BAKES"))
        return saved.error();
    return result;
}

Result<std::vector<uint8_t>> imageMipChain(std::span<const uint8_t> rgba, uint32_t width, uint32_t height, const std::string& filter) {
    const auto* services = bindingContext().services;
    auto* tasks = services ? services->tasks : nullptr;
    if (filter == "bc5-tensor") {
        constexpr auto format = asset::BcFormat::Bc5;
        if (!width || !height || width > 16384 || height > 16384 ||
            asset::bcLevelBytes(format, width, height) > rgba.size())
            return makeError(err::ASSET_1, "imageMipChain: expected one complete BC5 level within 16384 per axis");
        return asset::buildBc5Footprint(rgba.data(), width, height, tasks);
    }
    if (width == 0 || height == 0 || size_t(width) * height > rgba.size() / 4)
        return makeError(err::ASSET_1, "imageMipChain: expected one nonempty RGBA8 level");
    if (filter == "normal-tensor" || filter == "linear-tensor")
        return asset::buildNormalFootprint(rgba.data(), width, height, filter == "normal-tensor", true, tasks);
    if (filter == "normal-rms" || filter == "linear-rms")
        return asset::buildNormalFootprint(rgba.data(), width, height, filter == "normal-rms", false, tasks);
    if (filter == "normal")
        return asset::buildMipChainNormalRgba8(rgba.data(), width, height, nullptr, tasks);
    if (filter != "srgb" && filter != "linear")
        return makeError(
            err::ASSET_1,
            "imageMipChain: expected linear, srgb, normal, bc5-tensor or a linear/normal RMS or tensor filter");
    return asset::buildMipChainRgba8(rgba.data(), width, height, filter == "srgb", nullptr, tasks);
}

static Result<CookedImage> cookPixels(std::span<const uint8_t> rgba, uint32_t width, uint32_t height,
                                      const asset::TextureCookRequest& request) {
    if (width == 0 || height == 0 || size_t(width) * height > rgba.size() / 4)
        return makeError(err::ASSET_1, "expected one nonempty RGBA8 level");
    const size_t needed = size_t(width) * height * 4;
    asset::DecodedImage image;
    image.width = width;
    image.height = height;
    image.data.assign(rgba.begin(), rgba.begin() + static_cast<std::ptrdiff_t>(needed));
    auto cooked = asset::cookTexture(image, request);
    if (!cooked) return cooked.error();
    return toCookedImage(cooked.takeValue(), request.cutout.has_value());
}

Result<CookedImage> imageCompress(std::span<const uint8_t> rgba, uint32_t width, uint32_t height,
                                  const std::string& use, bool srgb, const std::string& format) {
    asset::TextureCookRequest request;
    if (!parseUse(use, request.use))
        return makeError(err::ASSET_1, "imageCompress: expected color, data, normal or mask");
    if (!validFormat(format))
        return makeError(err::ASSET_1, "imageCompress: expected auto, rgba8, bc7, bc5 or bc4");
    request.srgb = srgb;
    request.format = format;
    return cookPixels(rgba, width, height, request);
}

Result<CookedImage> imageCutout(std::span<const uint8_t> rgba, uint32_t width, uint32_t height, bool srgb,
                                const std::string& format, float alphaTest, bool linear, bool repeatU, bool repeatV) {
    if (format != "auto" && format != "rgba8" && format != "bc7")
        return makeError(err::ASSET_1, "imageCutout: expected auto, rgba8 or bc7");
    asset::TextureCookRequest request;
    request.srgb = srgb;
    request.format = format;
    request.cutout = asset::CutoutFilter{alphaTest, linear, repeatU, repeatV};
    return cookPixels(rgba, width, height, request);
}

namespace {
struct Load {
    uint32_t ticket;
    std::string path, mode;
    double scale;
    bool compress, srgb;
    std::string format;
};

// The host owns immutable paths and the mounted archive until stopAssetLoads joins.
// Never use V8, GPU objects or the main thread's synchronous task scheduler here.
Result<AssetResult> loadAsset(const Load& job, TaskSystem& tasks) {
    AssetResult out;
    out.ticket = job.ticket;
    if (job.mode == "model") {
        auto baked = assetCook(job.path, job.scale, job.compress);
        if (!baked)
            return baked.error();
        auto bytes = fsRead(baked.value());
        if (!bytes)
            return bytes.error();
        out.data = bytes.takeValue();
        return out;
    }
    if (job.mode == "image") {
        const auto use = job.format == "bc5" ? "normal" : job.format == "bc4" ? "mask" : job.srgb ? "color" : "data";
        auto cooked = imageCook(job.path, use, job.srgb, job.format);
        if (!cooked)
            return cooked.error();
        auto& image = cooked.value();
        if (image.format != "rgba8") {
            out.width = image.width;
            out.height = image.height;
            out.levels = image.levels;
            out.format = image.format;
            out.data = std::move(image.data);
            if (out.format == "bc5" && out.levels > 1) {
                if (!out.width || !out.height || out.width > 16384 || out.height > 16384 ||
                    asset::bcLevelBytes(asset::BcFormat::Bc5, out.width, out.height) > out.data.size())
                    return makeError(err::ASSET_1, "invalid BC5 image: " + job.path);
                if (!tasks.threadCount())
                    tasks.init(std::clamp(std::thread::hardware_concurrency() / 4, 1u, 4u));
                out.directions = asset::buildBc5Footprint(out.data.data(), out.width, out.height, &tasks);
            }
            return out;
        }
    } else if (job.mode != "decode")
        return makeError(err::ASSET_1, "unknown asset load mode");
    auto decoded = imageDecode(job.path);
    if (!decoded)
        return decoded.error();
    out.width = decoded.value().width;
    out.height = decoded.value().height;
    out.format = decoded.value().hdr ? "rgba32f" : "rgba8";
    out.data = std::move(decoded.value().data);
    return out;
}

struct AssetQueue {
    std::mutex mutex;
    std::condition_variable changed;
    std::deque<Load> pending;
    std::deque<std::pair<uint32_t, Result<AssetResult>>> ready;
    bool stopping = false;
    uint32_t serial = 0, consumed = 0;
    std::thread worker;

    ~AssetQueue() {
        {
            std::lock_guard lock(mutex);
            stopping = true;
        }
        changed.notify_one();
        if (worker.joinable())
            worker.join();
    }

    void run() {
        TaskSystem tasks;
        std::unique_lock lock(mutex);
        for (;;) {
            changed.wait(lock, [this] { return stopping || (!pending.empty() && ready.size() < 2); });
            if (stopping)
                return;
            Load job = std::move(pending.front());
            pending.pop_front();
            lock.unlock();
            auto result = [&]() -> Result<AssetResult> {
                try {
                    return loadAsset(job, tasks);
                } catch (const std::exception& e) {
                    return makeError(err::ASSET_1, job.path + ": " + e.what());
                }
            }();
            lock.lock();
            ready.emplace_back(job.ticket, std::move(result));
            changed.notify_all();
        }
    }
};
std::unique_ptr<AssetQueue> loads;
}  // namespace

void stopAssetLoads() {
    loads.reset();
}

uint32_t assetSubmit(const std::string& path, const std::string& mode, double scale, bool compress, bool srgb,
                     const std::string& format) {
    if (!loads) {
        loads = std::make_unique<AssetQueue>();
        loads->worker = std::thread(&AssetQueue::run, loads.get());
    }
    std::lock_guard lock(loads->mutex);
    if (++loads->serial == 0)
        ++loads->serial;
    loads->pending.push_back({loads->serial, path, mode, scale, compress, srgb, format});
    loads->changed.notify_one();
    return loads->serial;
}

Result<AssetResult> assetPoll(uint32_t ticket, bool wait) {
    if (!loads)
        return makeError(err::ASSET_1, "no active asset queue");
    std::unique_lock lock(loads->mutex);
    if (wait && ticket && ticket <= loads->serial && ticket > loads->consumed)
        loads->changed.wait(lock, [] { return !loads->ready.empty(); });
    if (loads->ready.empty())
        return AssetResult{};
    if (loads->ready.front().first != ticket)
        return makeError(err::ASSET_1, "poll assets in submission order");
    auto result = std::move(loads->ready.front().second);
    loads->ready.pop_front();
    loads->consumed = ticket;
    loads->changed.notify_one();
    return result;
}

}  // namespace nova::script::api
