// Virtualized geometry natives declared in api/vgeo_api.h: baking, container tables and asynchronous page loading.

#include "../api/vgeo_api.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <filesystem>
#include <format>
#include <functional>
#include <map>
#include <mutex>
#include <thread>

#include "host_internal.h"
#include "nova/asset/vgeo.h"
#include "nova/gpu/gpu.h"
#include "nova/rhi/device.h"
#include "vg_directstorage.h"

namespace nova::script::api {
namespace {

namespace fs = std::filesystem;

struct ReadyPage {
    uint32_t page, slot;
    uint64_t pool;
    std::vector<uint8_t> data;
    Error failure{};
};

struct Loader {
    std::shared_ptr<asset::VgContainer> container;
    std::mutex mutex;
    std::condition_variable wake;
    struct Request {
        uint32_t page, slot;
        uint64_t pool;
    };
    std::deque<Request> queue;
    std::deque<ReadyPage> ready;
    std::vector<std::thread> workers;
    std::atomic<uint32_t> pending{0};
    uint64_t pendingPool = 0;
    bool stop = false;

    // DirectStorage path (script thread only): requests go to the DirectStorage queue, which writes into the pool itself.
    std::unique_ptr<VgDirect> direct;
    void* directPool = nullptr;   // ID3D12Resource* of the pool buffer
    uint64_t poolId = 0;
    struct DirectTag {
        uint32_t page, slot;
    };
    std::vector<DirectTag> tags;
    std::vector<uint32_t> freeTags;
    std::deque<Request> backlog;   // waiting for room in the DirectStorage queue
    std::string backend = "cpu";

    explicit Loader(std::shared_ptr<asset::VgContainer> c) : container(std::move(c)) {
        for (unsigned i = 0; i < 2; ++i) workers.emplace_back([this] { run(); });
    }
    ~Loader() {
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
            ReadyPage p{r.page, r.slot, r.pool, std::vector<uint8_t>(asset::kVgPageBytes)};
            auto ok = container->readPage(r.page, p.data.data());
            if (!ok) p.failure = ok.error();
            std::lock_guard lock(mutex);
            ready.push_back(std::move(p));
        }
    }
};

std::mutex g_mutex;
std::map<uint32_t, std::unique_ptr<Loader>> g_loaders;
uint32_t g_nextId = 1;

Loader* find(uint32_t id) {
    std::lock_guard lock(g_mutex);
    auto it = g_loaders.find(id);
    return it == g_loaders.end() ? nullptr : it->second.get();
}

// Moves backlogged requests into the DirectStorage queue and starts them.
void feedDirect(Loader& l) {
    bool any = false;
    while (!l.backlog.empty()) {
        const bool reuse = !l.freeTags.empty();
        const uint32_t tag = reuse ? l.freeTags.back() : static_cast<uint32_t>(l.tags.size());
        const Loader::Request& r = l.backlog.front();
        const asset::VgPageEntry& entry = l.container->pages()[r.page];
        if (!l.direct->enqueue(entry, static_cast<ID3D12Resource*>(l.directPool), static_cast<uint64_t>(r.slot) * asset::kVgPageBytes, tag)) break;
        if (reuse) {
            l.freeTags.pop_back();
            l.tags[tag] = {r.page, r.slot};
        } else {
            l.tags.push_back({r.page, r.slot});
        }
        l.backlog.pop_front();
        any = true;
    }
    if (any) l.direct->submit();
}

fs::path projectPath(const std::string& path) {
    const HostServices* s = bindingContext().services;
    fs::path p = fs::path(std::u8string(path.begin(), path.end()));
    if (p.is_relative() && s) p = s->projectDir / p;
    return mapUserPath(p);
}

template <class T>
std::vector<uint8_t> bytesOf(const std::vector<T>& v) {
    std::vector<uint8_t> out(v.size() * sizeof(T));
    if (!out.empty()) std::memcpy(out.data(), v.data(), out.size());
    return out;
}

}  // namespace

namespace {

// Local NVG1 cache identity. Include every raster input and its boundaries, not the scheduling policy.
// Bump the recipe when baking or generating the same input produces a different mesh.
struct BakeKey {
    uint64_t value = 14695981039346656037ull;

    void number(uint64_t n) {
        for (unsigned i = 0; i < 8; ++i) {
            value = (value ^ (n & 255u)) * 1099511628211ull;
            n >>= 8;
        }
    }
    void bytes(std::span<const uint8_t> data) {
        number(data.size());
        for (uint8_t b : data) value = (value ^ b) * 1099511628211ull;
    }
    fs::path file(fs::path base, bool compress, bool procedural) {
        number(compress);
        const auto suffix = std::format("-vg3-{}-{:016x}", procedural ? "p" : "m", value);
        fs::path name = base.stem();
        name += suffix;
        name += base.extension();
        return base.replace_filename(name);
    }
};

/// Writes `meshCount` meshes (mesh i comes from makeSource(i)) into the content-keyed container `out`.
Result<VgBakeResult> bakeContainer(const fs::path& out, uint32_t meshCount, const std::function<Result<asset::VgSource>(uint32_t)>& makeSource, bool compress, uint32_t threads) {
    VgBakeResult result;
    result.path = out.generic_string();
    std::error_code ec;
    if (fs::exists(out, ec)) {
        auto c = asset::VgContainer::open(out);
        if (c && c.value()->meshes().size() == meshCount) {
            result.meshes = static_cast<uint32_t>(c.value()->meshes().size());
            result.triangles = static_cast<double>(c.value()->triangles());
            result.bytes = static_cast<double>(fs::file_size(out, ec));
            result.cached = true;
            return result;
        }
    }
    const auto begin = std::chrono::steady_clock::now();
    fs::path tmp = out;
    tmp += ".tmp";
    // Destruction order matters on Windows. Close the writer before removing an incomplete file.
    struct StagingFile {
        const fs::path& path;
        bool published = false;
        ~StagingFile() {
            std::error_code ignored;
            if (!published && fs::is_regular_file(path, ignored)) fs::remove(path, ignored);
        }
    } staging{tmp};
    asset::VgWriter writer(tmp, compress);
    const uint32_t n = meshCount;
    const uint32_t workers = std::min(n, std::max(1u, threads ? threads : std::thread::hardware_concurrency()));
    std::atomic<uint32_t> next{0};
    // Meshes are appended in request order (mesh index i of the container is request i): a worker that finished early waits for its turn.
    std::mutex turnMutex;
    std::condition_variable turnWake;
    uint32_t turn = 0;
    bool aborted = false;
    std::mutex errorMutex;
    std::string firstError;
    std::vector<std::thread> pool;
    for (uint32_t w = 0; w < workers; ++w) {
        pool.emplace_back([&] {
            auto fail = [&](const std::string& message) {
                std::lock_guard lock(errorMutex);
                if (firstError.empty()) firstError = message;
                std::lock_guard turnLock(turnMutex);
                aborted = true;
                turnWake.notify_all();
            };
            for (;;) {
                const uint32_t i = next.fetch_add(1);
                if (i >= n) return;
                auto src = makeSource(i);
                if (!src) return fail(src.error().describe());
                auto built = asset::buildVgMesh(src.value());
                if (!built) return fail(built.error().describe());
                std::unique_lock turnLock(turnMutex);
                turnWake.wait(turnLock, [&] { return turn == i || aborted; });
                if (aborted) return;
                auto added = writer.add(built.takeValue());
                if (!added) {
                    turnLock.unlock();
                    return fail(added.error().describe());
                }
                ++turn;
                turnWake.notify_all();
            }
        });
    }
    for (auto& t : pool) t.join();
    if (!firstError.empty()) return makeError(err::ASSET_1, firstError);
    if (auto f = writer.finish(); !f) return f.error();
    fs::rename(tmp, out, ec);
    if (ec) return makeError(err::IO_1, "cannot move " + tmp.string() + " to " + out.string() + ": " + ec.message());
    staging.published = true;
    auto c = asset::VgContainer::open(out);
    if (!c) return c.error();
    result.meshes = static_cast<uint32_t>(c.value()->meshes().size());
    result.triangles = static_cast<double>(c.value()->triangles());
    result.bytes = static_cast<double>(fs::file_size(out, ec));
    result.seconds = std::chrono::duration<double>(std::chrono::steady_clock::now() - begin).count();
    return result;
}

}  // namespace

Result<VgBakeResult> vgBakeProcedural(const std::string& path, const std::vector<std::string>& kinds, const std::vector<uint32_t>& seeds,
                                      const std::vector<uint32_t>& triangles, bool compress, uint32_t threads) {
    const HostServices* s = bindingContext().services;
    const fs::path out = projectPath(path);
    const bool inUserDir = s && !s->userDir.empty() && out.generic_string().rfind(s->userDir.generic_string(), 0) == 0;
    if (!s || (!inUserDir && out.generic_string().find("/.nova/") == std::string::npos))
        return makeError(err::ASSET_2, "virtual geometry containers are written under <project>/.nova/ (got '" + path + "')");
    if (kinds.empty() || kinds.size() != seeds.size() || kinds.size() != triangles.size())
        return makeError(err::ASSET_1, "vgBakeProcedural: kinds, seeds and triangles need one element per mesh");
    BakeKey key;
    key.number(kinds.size());
    for (size_t i = 0; i < kinds.size(); ++i) {
        key.bytes({reinterpret_cast<const uint8_t*>(kinds[i].data()), kinds[i].size()});
        key.number(seeds[i]);
        key.number(triangles[i]);
    }
    return bakeContainer(key.file(out, compress, true), static_cast<uint32_t>(kinds.size()),
                         [&](uint32_t i) { return asset::makeProceduralMesh(kinds[i], seeds[i], triangles[i]); }, compress, threads);
}

Result<VgBakeResult> vgBakeMeshes(const std::string& path, std::span<const uint8_t> positions, std::span<const uint8_t> normals, std::span<const uint8_t> uvs,
                                  std::span<const uint8_t> indices, const std::vector<uint32_t>& vertexCounts, const std::vector<uint32_t>& indexCounts,
                                  bool compress, uint32_t threads) {
    return vgBakeMeshStreams(path, positions, normals, uvs, indices, vertexCounts, indexCounts, compress, threads, {}, {});
}

Result<VgBakeResult> vgBakeMeshStreams(const std::string& path, std::span<const uint8_t> positions, std::span<const uint8_t> normals,
                                      std::span<const uint8_t> uvs, std::span<const uint8_t> indices, const std::vector<uint32_t>& vertexCounts,
                                      const std::vector<uint32_t>& indexCounts, bool compress, uint32_t threads,
                                      const std::vector<uint32_t>& masks, std::span<const uint8_t> attributes) {
    const HostServices* s = bindingContext().services;
    fs::path out = projectPath(path);
    const bool inUserDir = s && !s->userDir.empty() && out.generic_string().rfind(s->userDir.generic_string(), 0) == 0;
    if (!s || (!inUserDir && out.generic_string().find("/.nova/") == std::string::npos))
        return makeError(err::ASSET_2, "virtual geometry containers are written under <project>/.nova/ (got '" + path + "')");
    if (vertexCounts.size() != indexCounts.size() || vertexCounts.empty()) return makeError(err::ASSET_1, "vgBakeMeshes: vertexCounts and indexCounts need one element per mesh");
    if (!masks.empty() && masks.size() != vertexCounts.size()) return makeError(err::ASSET_1, "vgBakeMeshStreams: need one mask per mesh");
    std::vector<uint64_t> attributeStart(masks.size() + 1, 0);
    for (size_t i = 0; i < masks.size(); ++i) {
        if (masks[i] & ~(asset::kVgUv1 | asset::kVgColor | asset::kVgTangent)) return makeError(err::ASSET_1, "vgBakeMeshStreams: unknown attribute mask");
        attributeStart[i + 1] = attributeStart[i] + uint64_t(vertexCounts[i]) * asset::vgExtraFloats(masks[i]) * sizeof(float);
    }
    if (attributeStart.back() != attributes.size()) return makeError(err::ASSET_1, "vgBakeMeshStreams: attribute size does not match vertex layout");
    uint64_t totalVertices = 0, totalIndices = 0;
    for (size_t i = 0; i < vertexCounts.size(); ++i) {
        totalVertices += vertexCounts[i];
        totalIndices += indexCounts[i];
        if (indexCounts[i] % 3 != 0) return makeError(err::ASSET_1, std::format("vgBakeMeshes: mesh {} has {} indices (a multiple of 3 is needed)", i, indexCounts[i]));
    }
    if (positions.size() != totalVertices * 12 || indices.size() != totalIndices * 4) return makeError(err::ASSET_1, "vgBakeMeshes: the position or index data does not match the counts");
    if (!normals.empty() && normals.size() != positions.size()) return makeError(err::ASSET_1, "vgBakeMeshes: normals need one float3 per vertex (or none)");
    if (!uvs.empty() && uvs.size() != totalVertices * 8) return makeError(err::ASSET_1, "vgBakeMeshes: uvs need one float2 per vertex (or none)");
    BakeKey key;
    key.bytes(positions);
    key.bytes(normals);
    key.bytes(uvs);
    key.bytes(indices);
    key.number(vertexCounts.size());
    for (size_t i = 0; i < vertexCounts.size(); ++i) {
        key.number(vertexCounts[i]);
        key.number(indexCounts[i]);
    }
    if (!attributes.empty()) {
        key.number(2);   // NVG1 format version for extended clusters
        for (uint32_t mask : masks) key.number(mask);
        key.bytes(attributes);
    }
    out = key.file(out, compress, false);
    std::vector<uint64_t> vertexStart(vertexCounts.size() + 1, 0), indexStart(vertexCounts.size() + 1, 0);
    for (size_t i = 0; i < vertexCounts.size(); ++i) {
        vertexStart[i + 1] = vertexStart[i] + vertexCounts[i];
        indexStart[i + 1] = indexStart[i] + indexCounts[i];
    }
    auto source = [&](uint32_t i) -> Result<asset::VgSource> {
        asset::VgSource src;
        const uint64_t v0 = vertexStart[i], vn = vertexCounts[i], i0 = indexStart[i], in = indexCounts[i];
        src.positions.resize(vn * 3);
        std::memcpy(src.positions.data(), positions.data() + v0 * 12, vn * 12);
        if (!normals.empty()) { src.normals.resize(vn * 3); std::memcpy(src.normals.data(), normals.data() + v0 * 12, vn * 12); }
        if (!uvs.empty()) { src.uvs.resize(vn * 2); std::memcpy(src.uvs.data(), uvs.data() + v0 * 8, vn * 8); }
        if (!masks.empty() && masks[i]) {
            src.attributeMask = masks[i];
            const size_t count = attributeStart[i + 1] - attributeStart[i];
            src.attributes.resize(count / sizeof(float));
            if (count) std::memcpy(src.attributes.data(), attributes.data() + attributeStart[i], count);
        }
        src.indices.resize(in);
        std::memcpy(src.indices.data(), indices.data() + i0 * 4, in * 4);
        for (uint32_t index : src.indices)
            if (index >= vn) return makeError(err::ASSET_1, std::format("vgBakeMeshes: mesh {} has an index ({}) beyond its {} vertices", i, index, vn));
        return src;
    };
    return bakeContainer(out, static_cast<uint32_t>(vertexCounts.size()), source, compress, threads);
}

namespace {
Result<asset::VgSource> simplify(std::span<const uint8_t> positions, std::span<const uint8_t> normals, std::span<const uint8_t> indices,
                                 uint32_t targetTriangles, std::vector<uint32_t>& sourceVertices) {
    if (positions.empty() || indices.empty() || positions.size() % 12 != 0 || indices.size() % 12 != 0)
        return makeError(err::ASSET_1, "virtual ray mesh requires float3 positions and uint32 index triples");
    asset::VgSource src;
    src.positions.resize(positions.size() / 4);
    std::memcpy(src.positions.data(), positions.data(), positions.size());
    if (normals.size() == positions.size()) { src.normals.resize(normals.size() / 4); std::memcpy(src.normals.data(), normals.data(), normals.size()); }
    src.indices.resize(indices.size() / 4);
    std::memcpy(src.indices.data(), indices.data(), indices.size());
    const size_t vertexCount = src.positions.size() / 3;
    for (uint32_t index : src.indices)
        if (index >= vertexCount) return makeError(err::ASSET_1, "virtual ray mesh: an index is beyond the vertices");
    return asset::simplifyForProxy(src, targetTriangles, &sourceVertices);
}
}  // namespace

Result<VgRayRemap> vgRayRemap(std::span<const uint8_t> positions, std::span<const uint8_t> indices, uint32_t targetTriangles) {
    if (targetTriangles == 0) return makeError(err::ASSET_1, "vgRayRemap needs a positive triangle target");
    std::vector<uint32_t> sourceVertices;
    auto coarse = simplify(positions, {}, indices, targetTriangles, sourceVertices);
    if (!coarse) return coarse.error();
    return VgRayRemap{bytesOf(sourceVertices), bytesOf(coarse.value().indices)};
}

Result<std::vector<uint8_t>> vgSimplifyMesh(std::span<const uint8_t> positions, std::span<const uint8_t> normals, std::span<const uint8_t> indices,
                                            uint32_t targetTriangles, const std::string& part) {
    std::vector<uint32_t> sourceVertices;
    auto result = simplify(positions, normals, indices, std::max(targetTriangles, 1u), sourceVertices);
    if (!result) return result.error();
    const auto& coarse = result.value();
    if (part == "sourceVertices") return bytesOf(sourceVertices);
    if (part == "positions") return bytesOf(coarse.positions);
    if (part == "normals") return bytesOf(coarse.normals);
    if (part == "indices") return bytesOf(coarse.indices);
    return makeError(err::ASSET_1, "vgSimplifyMesh: part is positions, normals, indices or sourceVertices");
}

Result<VgContainerInfo> vgOpen(const std::string& path) {
    auto c = asset::VgContainer::open(projectPath(path));
    if (!c) return c.error();
    VgContainerInfo info;
    {
        std::lock_guard lock(g_mutex);
        info.id = g_nextId++;
        g_loaders[info.id] = std::make_unique<Loader>(c.value());
    }
    info.meshCount = static_cast<uint32_t>(c.value()->meshes().size());
    info.clusterCount = static_cast<uint32_t>(c.value()->clusters().size());
    info.childCount = static_cast<uint32_t>(c.value()->children().size());
    info.pageCount = static_cast<uint32_t>(c.value()->pages().size());
    info.pageBytes = asset::kVgPageBytes;
    info.triangles = static_cast<double>(c.value()->triangles());
    std::error_code ec;
    info.fileBytes = static_cast<double>(fs::file_size(c.value()->path(), ec));
    return info;
}

Result<VgRaySource> vgRaySource(const std::string& kind, uint32_t seed, uint32_t triangles) {
    auto generated = asset::makeProceduralMesh(kind, seed, triangles);
    if (!generated) return generated.error();
    const auto& src = generated.value();
    return VgRaySource{bytesOf(src.positions), bytesOf(src.normals), bytesOf(src.uvs), bytesOf(src.indices)};
}

Result<std::vector<uint8_t>> vgProxyMesh(const std::string& kind, uint32_t seed, uint32_t triangles, const std::string& part) {
    auto src = asset::makeProceduralMesh(kind, seed, triangles);
    if (!src) return src.error();
    if (part == "positions") return bytesOf(src.value().positions);
    if (part == "normals") return bytesOf(src.value().normals);
    if (part == "indices") return bytesOf(src.value().indices);
    if (part == "uvs") return bytesOf(src.value().uvs);
    return makeError(err::ASSET_1, "vgProxyMesh: part is positions, normals, uvs or indices");
}

Result<std::vector<uint8_t>> vgTable(uint32_t id, const std::string& name) {
    Loader* l = find(id);
    if (!l) return makeError(err::HANDLE_1, "virtual geometry container was closed or never opened");
    if (name == "meshes") return bytesOf(l->container->meshes());
    if (name == "clusters") return bytesOf(l->container->clusters());
    if (name == "children") return bytesOf(l->container->children());
    if (name == "pages") return bytesOf(l->container->pages());
    return makeError(err::ASSET_1, "unknown virtual geometry table '" + name + "'");
}

namespace {

Result<void> loadPages(uint32_t id, uint64_t poolBuffer, const std::vector<uint32_t>& pages, const std::vector<uint32_t>& slots, bool ordered) {
    Loader* l = find(id);
    if (!l) return makeError(err::HANDLE_1, "virtual geometry container was closed or never opened");
    if (pages.size() != slots.size()) return makeError(err::ASSET_1, "vgLoadPages: pages and slots need the same length");
    if (pages.empty()) return {};
    gpu::Gpu* g = bindingContext().services ? bindingContext().services->gpu : nullptr;
    const uint64_t bytes = g ? g->bufferBytes(poolBuffer) : 0;
    if (!bytes) return makeError(err::HANDLE_1, "vgLoadPages: a live GPU page pool is required");
    if (l->pending && l->pendingPool != poolBuffer) return makeError(err::ASSET_1, "vgLoadPages: another pool has pending requests");
    for (size_t i = 0; i < pages.size(); ++i) {
        if (pages[i] >= l->container->pages().size()) return makeError(err::ASSET_3, std::format("vgLoadPages: page {} out of range", pages[i]));
        if (slots[i] >= bytes / asset::kVgPageBytes) return makeError(err::ASSET_1, std::format("vgLoadPages: slot {} outside pool", slots[i]));
    }
    l->pendingPool = poolBuffer;
    l->pending += static_cast<uint32_t>(pages.size());
    if (!ordered && l->direct && l->poolId == poolBuffer) {
        for (size_t i = 0; i < pages.size(); ++i) l->backlog.push_back({pages[i], slots[i], poolBuffer});
        feedDirect(*l);
        return {};
    }
    {
        std::lock_guard lock(l->mutex);
        for (size_t i = 0; i < pages.size(); ++i) l->queue.push_back({pages[i], slots[i], poolBuffer});
    }
    l->wake.notify_all();
    return {};
}

Result<std::vector<VgPageResult>> pollPages(uint32_t id, uint32_t maxPages, bool throwOnFailure) {
    Loader* l = find(id);
    if (!l) return makeError(err::HANDLE_1, "virtual geometry container was closed or never opened");
    std::vector<VgPageResult> done;
    if (!maxPages || !l->pending) return done;
    gpu::Gpu* g = bindingContext().services ? bindingContext().services->gpu : nullptr;
    const bool live = g && g->bufferBytes(l->pendingPool);
    std::vector<VgDirect::Done> finished;
    if (l->direct) l->direct->poll(finished);
    std::vector<ReadyPage> take;
    {
        std::lock_guard lock(l->mutex);
        for (const VgDirect::Done& f : finished) {
            const Loader::DirectTag t = l->tags[f.tag];
            l->freeTags.push_back(f.tag);
            if (f.ok) l->ready.push_back({t.page, t.slot, l->poolId, {}});
            else l->queue.push_back({t.page, t.slot, l->poolId});   // retry the same bytes on CPU
        }
        while (!live && !l->backlog.empty()) {
            const auto& r = l->backlog.front();
            l->ready.push_back({r.page, r.slot, r.pool, {}});
            l->backlog.pop_front();
        }
        while (!l->ready.empty() && take.size() < maxPages) {
            ReadyPage& p = l->ready.front();
            if (!live) p.failure = makeError(err::HANDLE_1, "page pool disposed before completion");
            // A legacy poll must not consume successes and then throw away their results.
            const bool stop = throwOnFailure && p.failure.code;
            if (stop && !take.empty()) break;
            take.push_back(std::move(p));
            l->ready.pop_front();
            if (stop) break;
        }
    }
    if (l->direct && live) feedDirect(*l);
    if (!finished.empty() || !take.empty()) l->wake.notify_all();
    l->pending -= static_cast<uint32_t>(take.size());
    done.reserve(take.size());
    for (ReadyPage& p : take) {
        if (p.failure.code) {
            auto message = std::format("virtual geometry page {} (slot {}): {}", p.page, p.slot, p.failure.message);
            if (throwOnFailure) return makeError(*p.failure.code, std::move(message));
            done.push_back({p.page, p.slot, p.failure.code->str(), std::move(message)});
        } else {
            if (!p.data.empty()) g->record(gpu::CmdWriteBuffer{p.pool, static_cast<uint64_t>(p.slot) * asset::kVgPageBytes, std::move(p.data)});
            done.push_back({p.page, p.slot, {}, {}});
        }
    }
    return done;
}

}  // namespace

Result<void> vgLoadPages(uint32_t id, uint64_t poolBuffer, const std::vector<uint32_t>& pages, const std::vector<uint32_t>& slots) {
    return loadPages(id, poolBuffer, pages, slots, false);
}

Result<void> vgLoadOrdered(uint32_t id, uint64_t poolBuffer, const std::vector<uint32_t>& pages, const std::vector<uint32_t>& slots) {
    return loadPages(id, poolBuffer, pages, slots, true);
}

Result<std::vector<VgPageResult>> vgPollResults(uint32_t id, uint32_t maxPages) {
    return pollPages(id, maxPages, false);
}

Result<std::vector<VgPageLoad>> vgPoll(uint32_t id, uint32_t maxPages) {
    auto result = pollPages(id, maxPages, true);
    if (!result) return result.error();
    std::vector<VgPageLoad> done;
    done.reserve(result.value().size());
    for (const auto& p : result.value()) done.push_back({p.page, p.slot});
    return done;
}

Result<std::string> vgSetBackend(uint32_t id, const std::string& backend, uint64_t poolBuffer) {
    Loader* l = find(id);
    if (!l) return makeError(err::HANDLE_1, "virtual geometry container was closed or never opened");
    if (l->pending) return makeError(err::ASSET_1, "vgSetBackend: drain pending page loads first");
    if (backend != "auto" && backend != "cpu" && backend != "directstorage") return makeError(err::ASSET_1, "vgSetBackend: backend is auto, cpu or directstorage");
    gpu::Gpu* g = bindingContext().services ? bindingContext().services->gpu : nullptr;
    if (backend != "cpu" && l->direct && g && g->nativeBuffer(poolBuffer)) {
        // Only the pool buffer changed (it was reallocated smaller): keep the queue and the staging memory.
        l->directPool = g->nativeBuffer(poolBuffer);
        l->poolId = poolBuffer;
        return l->backend;
    }
    l->direct.reset();
    l->backend = "cpu";
    if (backend == "cpu") return l->backend;
    if (g && g->rhiDevice()) {
        void* resource = g->nativeBuffer(poolBuffer);
        if (resource) {
            l->direct = VgDirect::create(g->rhiDevice()->native(), l->container->path());
            if (l->direct) {
                l->directPool = resource;
                l->poolId = poolBuffer;
                l->backend = "directstorage";
            }
        }
    }
    if (backend == "directstorage" && l->backend != "directstorage") return makeError(err::ASSET_1, "DirectStorage is not available (dstorage.dll missing or no GPU device)");
    return l->backend;
}

Result<VgBenchResult> vgBenchLoad(uint32_t id, uint64_t poolBuffer, uint32_t count, uint32_t poolSlots, const std::string& backend) {
    Loader* l = find(id);
    if (!l) return makeError(err::HANDLE_1, "virtual geometry container was closed or never opened");
    const auto& pages = l->container->pages();
    if (pages.empty() || poolSlots == 0) return makeError(err::ASSET_1, "vgBenchLoad: the container has no pages or poolSlots is 0");
    VgBenchResult r;
    r.backend = backend;
    r.pages = count;
    const auto begin = std::chrono::steady_clock::now();
    if (backend == "directstorage") {
        gpu::Gpu* g = bindingContext().services ? bindingContext().services->gpu : nullptr;
        void* resource = g ? g->nativeBuffer(poolBuffer) : nullptr;
        if (g && poolSlots > g->bufferBytes(poolBuffer) / asset::kVgPageBytes) return makeError(err::ASSET_1, "vgBenchLoad: slots exceed pool");
        auto direct = (g && g->rhiDevice() && resource) ? VgDirect::create(g->rhiDevice()->native(), l->container->path()) : nullptr;
        if (!direct) return makeError(err::ASSET_1, "DirectStorage is not available (dstorage.dll missing or no GPU device)");
        uint32_t queued = 0, finished = 0;
        std::vector<VgDirect::Done> done;
        while (finished < count) {
            uint32_t batch = 0;
            while (queued < count && batch < 256) {
                const uint32_t page = queued % static_cast<uint32_t>(pages.size());
                if (!direct->enqueue(pages[page], static_cast<ID3D12Resource*>(resource), static_cast<uint64_t>(queued % poolSlots) * asset::kVgPageBytes, queued)) break;
                r.rawBytes += pages[page].codec == 1 ? pages[page].rawBytes : pages[page].storedBytes;
                r.storedBytes += pages[page].storedBytes;
                ++queued;
                ++batch;
            }
            if (batch > 0) direct->submit();
            done.clear();
            direct->poll(done);
            for (const auto& d : done) {
                if (!d.ok) return makeError(err::IO_1, "a DirectStorage request failed during the benchmark");
            }
            finished += static_cast<uint32_t>(done.size());
            if (done.empty() && batch == 0) std::this_thread::sleep_for(std::chrono::microseconds(200));
        }
    } else {
        std::atomic<uint32_t> next{0};
        std::mutex m;
        std::vector<std::thread> threads;
        std::string failure;
        for (unsigned t = 0; t < 4; ++t) {
            threads.emplace_back([&] {
                std::vector<uint8_t> buffer(asset::kVgPageBytes);
                for (;;) {
                    const uint32_t i = next.fetch_add(1);
                    if (i >= count) return;
                    const uint32_t page = i % static_cast<uint32_t>(pages.size());
                    if (auto ok = l->container->readPage(page, buffer.data()); !ok) {
                        std::lock_guard lock(m);
                        failure = ok.error().describe();
                    }
                }
            });
        }
        for (auto& t : threads) t.join();
        if (!failure.empty()) return makeError(err::IO_1, failure);
        for (uint32_t i = 0; i < count; ++i) {
            const auto& e = pages[i % static_cast<uint32_t>(pages.size())];
            r.rawBytes += e.codec == 1 ? e.rawBytes : e.storedBytes;
            r.storedBytes += e.storedBytes;
        }
    }
    r.seconds = std::chrono::duration<double>(std::chrono::steady_clock::now() - begin).count();
    r.gbPerSecond = r.rawBytes / std::max(r.seconds, 1e-9) / 1e9;
    return r;
}

uint32_t vgPending(uint32_t id) {
    Loader* l = find(id);
    return l ? l->pending.load() : 0;
}

Result<void> vgClose(uint32_t id) {
    std::unique_ptr<Loader> dead;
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
