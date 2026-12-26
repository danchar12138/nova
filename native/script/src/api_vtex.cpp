// Virtual texture natives declared in api/vtex_api.h: baking, container directory and asynchronous page loading .

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <filesystem>
#include <format>
#include <fstream>
#include <map>
#include <mutex>
#include <thread>

#include "../api/asset_api.h"
#include "../api/vtex_api.h"
#include "host_internal.h"
#include "nova/asset/image.h"
#include "nova/asset/vtex.h"
#include "nova/core/pak.h"
#include "nova/gpu/gpu.h"
#include "nova/rhi/device.h"
#include "vt_directstorage.h"

namespace nova::script::api {
namespace {

namespace fs = std::filesystem;

struct ReadyPage {
    uint32_t slot;
    uint64_t pool;
    uint32_t tilesPerRow;
    std::vector<uint8_t> data;
    uint32_t rowPitch;
};

struct VtLoader {
    std::shared_ptr<asset::VtFile> file;
    std::mutex mutex;
    std::condition_variable wake;
    struct Request {
        uint32_t texture, level, x, y, slot;
        uint64_t pool;
        uint32_t tilesPerRow;
    };
    std::deque<Request> queue;
    std::deque<ReadyPage> ready;
    std::vector<std::thread> workers;
    std::atomic<uint32_t> pending{0};
    bool stop = false;

    // DirectStorage path (script thread only): the queue reads the tile straight into the pool texture.
    std::unique_ptr<VtDirect> direct;
    void* directPool = nullptr;   // ID3D12Resource* of the pool texture
    uint64_t poolId = 0;
    std::vector<Request> tags;
    std::vector<uint32_t> freeTags;
    std::deque<Request> backlog;
    std::vector<uint32_t> poolDone;   // slots completed by DirectStorage, waiting to be reported
    std::string backend = "cpu";

    explicit VtLoader(std::shared_ptr<asset::VtFile> f) : file(std::move(f)) {
        for (unsigned i = 0; i < 3; ++i) workers.emplace_back([this] { run(); });
    }
    ~VtLoader() {
        {
            std::lock_guard lock(mutex);
            stop = true;
        }
        wake.notify_all();
        for (auto& t : workers) t.join();
    }
    void run() {
        for (;;) {
            Request r;
            {
                std::unique_lock lock(mutex);
                wake.wait(lock, [&] { return stop || (!queue.empty() && ready.size() < 512); });
                if (stop) return;
                r = queue.front();
                queue.pop_front();
            }
            const uint32_t flags = file->textures()[r.texture].flags;
            ReadyPage p{r.slot, r.pool, r.tilesPerRow, std::vector<uint8_t>(asset::vtPageBytes(flags)), asset::vtRowPitch(flags)};
            if (!file->readPage(r.texture, r.level, r.x, r.y, p.data.data())) std::fill(p.data.begin(), p.data.end(), uint8_t(0));
            std::lock_guard lock(mutex);
            ready.push_back(std::move(p));
        }
    }
};

std::mutex g_mutex;
std::map<uint32_t, std::unique_ptr<VtLoader>> g_loaders;
uint32_t g_nextId = 1;

VtLoader* findLoader(uint32_t id) {
    std::lock_guard lock(g_mutex);
    auto it = g_loaders.find(id);
    return it == g_loaders.end() ? nullptr : it->second.get();
}

fs::path projectPath(const std::string& path) {
    const HostServices* s = bindingContext().services;
    fs::path p = fs::path(std::u8string(path.begin(), path.end()));
    if (p.is_relative() && s) p = s->projectDir / p;
    return mapUserPath(p);
}

void feedDirect(VtLoader& l) {
    bool any = false;
    while (!l.backlog.empty()) {
        const bool reuse = !l.freeTags.empty();
        const uint32_t tag = reuse ? l.freeTags.back() : static_cast<uint32_t>(l.tags.size());
        const VtLoader::Request& r = l.backlog.front();
        const uint64_t offset = l.file->pageOffset(r.texture, r.level, r.x, r.y);
        if (!l.direct->enqueue(offset, asset::vtPageBytes(l.file->textures()[r.texture].flags), static_cast<ID3D12Resource*>(l.directPool), (r.slot % r.tilesPerRow) * asset::kVtTile, (r.slot / r.tilesPerRow) * asset::kVtTile, tag)) break;
        if (reuse) {
            l.freeTags.pop_back();
            l.tags[tag] = r;
        } else {
            l.tags.push_back(r);
        }
        l.backlog.pop_front();
        any = true;
    }
    if (any) l.direct->submit();
}

uint64_t hashMix(uint64_t h, const void* data, size_t n) {
    const uint8_t* p = static_cast<const uint8_t*>(data);
    for (size_t i = 0; i < n; ++i) h = (h ^ p[i]) * 1099511628211ull;
    return h;
}

}  // namespace

Result<VtBakeResult> vtBake(const std::string& path, const std::vector<std::string>& files,
                            const std::vector<std::string>& usages, const std::vector<uint32_t>& wraps,
                            uint32_t quality) {
    struct VtSource {
        std::string file, usage;
        bool wrap;
    };
    const size_t count = files.size();
    if (quality > 2)
        return makeError(err::ASSET_1, "vtBake: quality must be 0, 1 or 2");
    if (usages.size() != count || wraps.size() != count)
        return makeError(err::ASSET_1, "vtBake: files, usages and wraps need one element per source");
    std::vector<VtSource> sources;
    for (size_t i = 0; i < count; ++i) {
        if (usages[i] != "color" && usages[i] != "normal" && usages[i] != "data")
            return makeError(err::ASSET_1, "vtBake: invalid usage");
        sources.push_back({files[i], usages[i], wraps[i] != 0});
    }
    const HostServices* s = bindingContext().services;
    fs::path out = projectPath(path);
    if (!s)
        return makeError(err::ASSET_2, "vtBake: missing project directory");
    const auto root = s->userDir.empty() ? s->projectDir / ".nova" : s->userDir;
    std::error_code ec;
    const auto relative = fs::relative(out, root, ec);
    if (ec || relative.empty() || relative == "." || *relative.begin() == ".." || !out.has_filename() ||
        out.filename() == ".." || out.filename() == ".")
        return makeError(err::ASSET_2, "vtBake: expected a container under <project>/.nova/");
    if (sources.empty()) return makeError(err::ASSET_1, "vtBake: no sources");
    // The file name carries a hash of what goes in: a changed source is a different file.
    uint64_t hash = 1469598103934665603ull;
    hash = hashMix(hash, &asset::kTextureCookVersion, sizeof(asset::kTextureCookVersion));
    hash = hashMix(hash, &quality, sizeof(quality));
    hash = hashMix(hash, &asset::kVtPageBytes, sizeof(asset::kVtPageBytes));
    constexpr uint32_t kFormat = 3;   // container format version (vtex_file.cpp)
    hash = hashMix(hash, &kFormat, sizeof(kFormat));
    // The logical request survives relocation. A packaged stream must support random access without
    // reading the entire container into memory, including when DirectStorage owns the page loads.
    bool projectInputs = true;
    for (const auto& src : sources) {
        // User-generated files may change between sessions. Never freeze them into a release.
        const auto source = fs::path(std::u8string(src.file.begin(), src.file.end())).lexically_normal();
        if (source.is_absolute() || source.empty() || *source.begin() == ".." || *source.begin() == ".nova" ||
            *source.begin() == "saves")
            projectInputs = false;
        const auto length = src.file.size();
        hash = hashMix(hash, &length, sizeof(length));
        hash = hashMix(hash, src.file.data(), length);
        hash = hashMix(hash, src.usage.data(), src.usage.size());
        hash = hashMix(hash, &src.wrap, 1);
    }
    const auto key = std::format("{:016x}", hash);
    VtBakeResult result;
    result.textures = static_cast<uint32_t>(count);
    if (const auto* archive = pak::mounted(); archive && projectInputs) {
        const auto stream = archive->file().parent_path() / "vt" / (key + ".nvt");
        if (fs::is_regular_file(stream, ec)) {
            const auto name = stream.generic_u8string();
            result.path.assign(name.begin(), name.end());
            result.bytes = static_cast<double>(fs::file_size(stream, ec));
            if (ec)
                return makeError(err::ASSET_1, "vtBake: cannot read packaged stream " + key);
            result.cached = true;
            return result;
        }
    }
    // Hash the very bytes used for baking. Size and timestamps can survive a content edit.
    std::vector<std::vector<uint8_t>> inputs;
    for (const auto& src : sources) {
        auto bytes = fsRead(src.file);
        if (!bytes)
            return bytes.error();
        auto& data = inputs.emplace_back(bytes.takeValue());
        const auto size = data.size();
        hash = hashMix(hash, &size, sizeof(size));
        hash = hashMix(hash, data.data(), size);
    }
    out.replace_filename(out.stem().wstring() + std::format(L"-{:016x}", hash) + out.extension().wstring());
    const auto name = out.generic_u8string();
    result.path.assign(name.begin(), name.end());
    const auto finish = [&]() -> Result<VtBakeResult> {
        result.bytes = static_cast<double>(fs::file_size(out, ec));
        if (ec)
            return makeError(err::ASSET_1, "vtBake: missing file " + result.path);
        if (projectInputs && !pak::mounted()) {
            if (const char* file = std::getenv("NOVA_RECORD_BAKES"); file && *file) {
                std::ofstream list(fs::path(std::u8string(file, file + std::strlen(file))), std::ios::app);
                list << "vt:" << key << "\t" << result.path << "\n";
                list.close();
                if (!list)
                    return makeError(err::IO_1, "vtBake: cannot record " + result.path);
            }
        }
        return result;
    };
    if (fs::exists(out, ec)) {
        auto f = asset::VtFile::open(out);
        if (f && f.value()->textures().size() == count) {
            result.cached = true;
            return finish();
        }
    }
    const auto begin = std::chrono::steady_clock::now();
    std::vector<asset::VtBakeTexture> textures;
    for (size_t i = 0; i < count; ++i) {
        const auto& src = sources[i];
        const uint32_t wrapFlag = src.wrap ? asset::kVtFlagWrap : 0;
        auto decoded = asset::decodeImageMemory(inputs[i], src.file);
        if (!decoded)
            return decoded.error();
        std::vector<uint8_t>().swap(inputs[i]);
        const uint32_t w = decoded.value().width, h = decoded.value().height;
        const bool color = src.usage == "color";
        asset::VtBakeTexture t;
        t.width = w;
        t.height = h;
        t.flags = wrapFlag | (color ? asset::kVtFlagSrgb : 0);
        t.use = color                   ? asset::TextureUse::Color
                : src.usage == "normal" ? asset::TextureUse::Normal
                                        : asset::TextureUse::Data;
        auto image = std::make_shared<asset::DecodedImage>(decoded.takeValue());
        if (image->hdr)
            return makeError(err::ASSET_1, "vtBake: HDR images are not supported");
        t.pixels = [image]() -> Result<std::vector<uint8_t>> { return std::move(image->data); };
        textures.push_back(std::move(t));
    }
    if (auto r = asset::bakeVtContainer(out, std::move(textures), static_cast<int>(quality)); !r) return r.error();
    result.seconds = std::chrono::duration<double>(std::chrono::steady_clock::now() - begin).count();
    return finish();
}

Result<VtOpenInfo> vtOpen(const std::string& path) {
    auto f = asset::VtFile::open(projectPath(path));
    if (!f) return f.error();
    VtOpenInfo info;
    {
        std::lock_guard lock(g_mutex);
        info.id = g_nextId++;
        g_loaders[info.id] = std::make_unique<VtLoader>(f.value());
    }
    info.textureCount = static_cast<uint32_t>(f.value()->textures().size());
    std::error_code ec;
    info.fileBytes = static_cast<double>(fs::file_size(f.value()->path(), ec));
    return info;
}

Result<std::vector<uint8_t>> vtDirectory(uint32_t id) {
    VtLoader* l = findLoader(id);
    if (!l) return makeError(err::HANDLE_1, "virtual texture container was closed or never opened");
    const auto& t = l->file->textures();
    std::vector<uint8_t> out(t.size() * sizeof(asset::VtTexture));
    if (!out.empty()) std::memcpy(out.data(), t.data(), out.size());
    return out;
}

Result<std::vector<uint8_t>> vtTail(uint32_t id, uint32_t texture) {
    VtLoader* l = findLoader(id);
    if (!l) return makeError(err::HANDLE_1, "virtual texture container was closed or never opened");
    if (texture >= l->file->textures().size()) return makeError(err::ASSET_1, "virtual texture index out of range");
    std::vector<uint8_t> out(asset::vtTailBytes(l->file->textures()[texture].flags));
    if (auto r = l->file->readTail(texture, out.data()); !r) return r.error();
    return out;
}

Result<std::string> vtSetBackend(uint32_t id, const std::string& backend, uint64_t poolTexture) {
    VtLoader* l = findLoader(id);
    if (!l) return makeError(err::HANDLE_1, "virtual texture container was closed or never opened");
    if (l->pending.load() != 0)
        return makeError(err::ASSET_1, "vtSetBackend: wait for pending page loads");
    if (backend != "auto" && backend != "cpu" && backend != "directstorage") return makeError(err::ASSET_1, "vtSetBackend: backend is auto, cpu or directstorage");
    gpu::Gpu* g = bindingContext().services ? bindingContext().services->gpu : nullptr;
    l->direct.reset();
    l->backend = "cpu";
    if (backend == "cpu") return l->backend;
    if (g && g->rhiDevice()) {
        void* resource = g->nativeTexture(poolTexture);
        if (resource) {
            l->direct = VtDirect::create(g->rhiDevice()->native(), l->file->path());
            if (l->direct) {
                l->directPool = resource;
                l->poolId = poolTexture;
                l->backend = "directstorage";
            }
        }
    }
    if (backend == "directstorage" && l->backend != "directstorage") return makeError(err::ASSET_1, "DirectStorage is not available (dstorage.dll missing, no GPU device or the pool texture is not a streaming texture)");
    return l->backend;
}

Result<void> vtLoadPages(uint32_t id, uint64_t poolTexture, uint32_t tilesPerRow, const std::vector<uint32_t>& requests) {
    VtLoader* l = findLoader(id);
    if (!l) return makeError(err::HANDLE_1, "virtual texture container was closed or never opened");
    if (requests.size() % 5 != 0 || tilesPerRow == 0) return makeError(err::ASSET_1, "vtLoadPages: five numbers per page and tilesPerRow > 0 are needed");
    const size_t n = requests.size() / 5;
    l->pending += static_cast<uint32_t>(n);
    if (l->direct && l->poolId == poolTexture) {
        for (size_t i = 0; i < n; ++i) l->backlog.push_back({requests[i * 5], requests[i * 5 + 1], requests[i * 5 + 2], requests[i * 5 + 3], requests[i * 5 + 4], poolTexture, tilesPerRow});
        feedDirect(*l);
        return {};
    }
    {
        std::lock_guard lock(l->mutex);
        for (size_t i = 0; i < n; ++i) l->queue.push_back({requests[i * 5], requests[i * 5 + 1], requests[i * 5 + 2], requests[i * 5 + 3], requests[i * 5 + 4], poolTexture, tilesPerRow});
    }
    l->wake.notify_all();
    return {};
}

Result<std::vector<VtPageLoad>> vtPoll(uint32_t id, uint32_t maxPages, uint64_t stagingTexture) {
    VtLoader* l = findLoader(id);
    if (!l) return makeError(err::HANDLE_1, "virtual texture container was closed or never opened");
    gpu::Gpu* g = bindingContext().services ? bindingContext().services->gpu : nullptr;
    std::vector<VtPageLoad> done;
    std::vector<ReadyPage> take;
    {
        std::lock_guard lock(l->mutex);
        while (!l->ready.empty() && take.size() < maxPages) {
            take.push_back(std::move(l->ready.front()));
            l->ready.pop_front();
        }
    }
    if (l->direct) {
        std::vector<VtDirect::Done> finished;
        l->direct->poll(finished);
        for (const VtDirect::Done& f : finished) {
            const VtLoader::Request t = l->tags[f.tag];
            l->freeTags.push_back(f.tag);
            if (f.ok) {
                done.push_back({t.slot});
            } else {
                std::lock_guard lock(l->mutex);   // the read failed: take the CPU path for this page
                l->queue.push_back(t);
                l->wake.notify_all();
            }
        }
        feedDirect(*l);
    }
    if (!take.empty()) l->wake.notify_all();
    for (ReadyPage& p : take) {
        done.push_back({p.slot});
        if (g) {
            g->record(gpu::CmdWriteTexture{stagingTexture, 0, 0, p.rowPitch, std::move(p.data)});
            gpu::CmdCopyTexture copy{stagingTexture, p.pool};
            copy.region = true;
            copy.width = copy.height = asset::kVtTile;
            copy.dstX = (p.slot % p.tilesPerRow) * asset::kVtTile;
            copy.dstY = (p.slot / p.tilesPerRow) * asset::kVtTile;
            g->record(copy);
        }
    }
    l->pending -= static_cast<uint32_t>(done.size());
    return done;
}

uint32_t vtPending(uint32_t id) {
    VtLoader* l = findLoader(id);
    return l ? l->pending.load() : 0;
}

Result<void> vtClose(uint32_t id) {
    std::unique_ptr<VtLoader> dead;
    {
        std::lock_guard lock(g_mutex);
        auto it = g_loaders.find(id);
        if (it == g_loaders.end()) return {};
        dead = std::move(it->second);
        g_loaders.erase(it);
    }
    return {};
}

}  // namespace nova::script::api
