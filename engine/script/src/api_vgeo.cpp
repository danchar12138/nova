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
#include <map>
#include <mutex>
#include <thread>

#include "host_internal.h"
#include "nova/asset/vgeo.h"
#include "nova/gpu/gpu.h"

namespace nova::script::api {
namespace {

namespace fs = std::filesystem;

struct ReadyPage {
    uint32_t page, slot;
    uint64_t pool;
    std::vector<uint8_t> data;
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
    bool stop = false;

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
            if (!ok) std::fill(p.data.begin(), p.data.end(), uint8_t(0));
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

fs::path projectPath(const std::string& path) {
    const HostServices* s = bindingContext().services;
    fs::path p = fs::path(std::u8string(path.begin(), path.end()));
    if (p.is_relative() && s) p = s->projectDir / p;
    return p;
}

template <class T>
std::vector<uint8_t> bytesOf(const std::vector<T>& v) {
    std::vector<uint8_t> out(v.size() * sizeof(T));
    if (!out.empty()) std::memcpy(out.data(), v.data(), out.size());
    return out;
}

}  // namespace

Result<VgBakeResult> vgBakeProcedural(const std::string& path, const std::vector<std::string>& kinds, const std::vector<uint32_t>& seeds,
                                      const std::vector<uint32_t>& triangles, bool compress, uint32_t threads) {
    const HostServices* s = bindingContext().services;
    const fs::path out = projectPath(path);
    if (!s || out.generic_string().find("/.nova/") == std::string::npos)
        return makeError(err::ASSET_2, "virtual geometry containers are written under <project>/.nova/ (got '" + path + "')");
    if (kinds.size() != seeds.size() || kinds.size() != triangles.size())
        return makeError(err::ASSET_1, "vgBakeProcedural: kinds, seeds and triangles need one element per mesh");
    VgBakeResult result;
    result.path = out.generic_string();
    std::error_code ec;
    if (fs::exists(out, ec)) {
        auto c = asset::VgContainer::open(out);
        if (c && c.value()->meshes().size() == kinds.size()) {
            result.meshes = static_cast<uint32_t>(c.value()->meshes().size());
            result.triangles = static_cast<double>(c.value()->triangles());
            result.bytes = static_cast<double>(fs::file_size(out, ec));
            result.cached = true;
            return result;
        }
    }
    const auto begin = std::chrono::steady_clock::now();
    const fs::path tmp = out.string() + ".tmp";
    asset::VgWriter writer(tmp, compress);
    const uint32_t n = static_cast<uint32_t>(kinds.size());
    const uint32_t workers = std::max(1u, threads ? threads : std::thread::hardware_concurrency());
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
                auto src = asset::makeProceduralMesh(kinds[i], seeds[i], triangles[i]);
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
    if (!firstError.empty()) {
        fs::remove(tmp, ec);
        return makeError(err::ASSET_1, firstError);
    }
    if (auto f = writer.finish(); !f) return f.error();
    fs::rename(tmp, out, ec);
    if (ec) return makeError(err::IO_1, "cannot move " + tmp.string() + " to " + out.string() + ": " + ec.message());
    auto c = asset::VgContainer::open(out);
    if (!c) return c.error();
    result.meshes = static_cast<uint32_t>(c.value()->meshes().size());
    result.triangles = static_cast<double>(c.value()->triangles());
    result.bytes = static_cast<double>(fs::file_size(out, ec));
    result.seconds = std::chrono::duration<double>(std::chrono::steady_clock::now() - begin).count();
    return result;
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

Result<std::vector<uint8_t>> vgTable(uint32_t id, const std::string& name) {
    Loader* l = find(id);
    if (!l) return makeError(err::HANDLE_1, "virtual geometry container was closed or never opened");
    if (name == "meshes") return bytesOf(l->container->meshes());
    if (name == "clusters") return bytesOf(l->container->clusters());
    if (name == "children") return bytesOf(l->container->children());
    if (name == "pages") return bytesOf(l->container->pages());
    return makeError(err::ASSET_1, "unknown virtual geometry table '" + name + "'");
}

Result<void> vgLoadPages(uint32_t id, uint64_t poolBuffer, const std::vector<uint32_t>& pages, const std::vector<uint32_t>& slots) {
    Loader* l = find(id);
    if (!l) return makeError(err::HANDLE_1, "virtual geometry container was closed or never opened");
    if (pages.size() != slots.size()) return makeError(err::ASSET_1, "vgLoadPages: pages and slots need the same length");
    {
        std::lock_guard lock(l->mutex);
        for (size_t i = 0; i < pages.size(); ++i) l->queue.push_back({pages[i], slots[i], poolBuffer});
        l->pending += static_cast<uint32_t>(pages.size());
    }
    l->wake.notify_all();
    return {};
}

Result<std::vector<VgPageLoad>> vgPoll(uint32_t id, uint32_t maxPages) {
    Loader* l = find(id);
    if (!l) return makeError(err::HANDLE_1, "virtual geometry container was closed or never opened");
    gpu::Gpu* g = bindingContext().services ? bindingContext().services->gpu : nullptr;
    std::vector<VgPageLoad> done;
    std::vector<ReadyPage> take;
    {
        std::lock_guard lock(l->mutex);
        while (!l->ready.empty() && take.size() < maxPages) {
            take.push_back(std::move(l->ready.front()));
            l->ready.pop_front();
        }
    }
    if (!take.empty()) l->wake.notify_all();
    for (ReadyPage& p : take) {
        done.push_back({p.page, p.slot});
        if (g) g->record(gpu::CmdWriteBuffer{p.pool, static_cast<uint64_t>(p.slot) * asset::kVgPageBytes, std::move(p.data)});
    }
    l->pending -= static_cast<uint32_t>(take.size());
    return done;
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
