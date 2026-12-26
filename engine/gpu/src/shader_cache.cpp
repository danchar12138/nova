#include "shader_cache.h"

#include <process.h>

#include <atomic>
#include <cstring>
#include <format>
#include <fstream>
#include <sstream>

namespace nova::gpu {

namespace {

constexpr char kMagic[4] = {'N', 'S', 'C', '2'};
// Bump when the serialized layout or the compiler options change.
constexpr const char* kCacheVersion = "nova-shader-cache-3-dxil";

uint64_t fnv1a(const void* data, size_t size, uint64_t h = 1469598103934665603ull) {
    const auto* p = static_cast<const uint8_t*>(data);
    for (size_t i = 0; i < size; ++i) {
        h ^= p[i];
        h *= 1099511628211ull;
    }
    return h;
}

bool fileHash(const std::filesystem::path& file, uint64_t& out) {
    std::ifstream in(file, std::ios::binary);
    if (!in) return false;
    std::stringstream ss;
    ss << in.rdbuf();
    const std::string text = ss.str();
    out = fnv1a(text.data(), text.size());
    return true;
}

struct Writer {
    std::vector<uint8_t> bytes;
    void raw(const void* data, size_t size) {
        const auto* p = static_cast<const uint8_t*>(data);
        bytes.insert(bytes.end(), p, p + size);
    }
    template <typename T>
    void put(T v) { raw(&v, sizeof v); }
    void str(const std::string& s) {
        put<uint32_t>(static_cast<uint32_t>(s.size()));
        raw(s.data(), s.size());
    }
};

struct Reader {
    const uint8_t* p;
    const uint8_t* end;
    bool ok = true;
    template <typename T>
    T get() {
        T v{};
        if (static_cast<size_t>(end - p) < sizeof(T)) {
            ok = false;
            return v;
        }
        std::memcpy(&v, p, sizeof v);
        p += sizeof v;
        return v;
    }
    std::string str() {
        const uint32_t n = get<uint32_t>();
        if (!ok || static_cast<size_t>(end - p) < n) {
            ok = false;
            return {};
        }
        std::string s(reinterpret_cast<const char*>(p), n);
        p += n;
        return s;
    }
    std::vector<uint8_t> bytes() {
        const uint32_t n = get<uint32_t>();
        if (!ok || static_cast<size_t>(end - p) < n) {
            ok = false;
            return {};
        }
        std::vector<uint8_t> v(p, p + n);
        p += n;
        return v;
    }
};

}  // namespace

std::string ShaderCache::entryName(const std::string& key) const {
    const std::string full = std::string(kCacheVersion) + "|" + key;
    const uint64_t a = fnv1a(full.data(), full.size());
    const uint64_t b = fnv1a(full.data(), full.size(), 0x9E3779B97F4A7C15ull);
    return std::format("{:016x}{:016x}.nsc", a, b);
}

namespace {

// Only the active .nsc image can enter a package. Stage both replacements separately,
// so concurrent readers never observe a half-written image, even during an undo.
bool publish(const std::filesystem::path& active, const std::vector<uint8_t>& bytes) {
    static std::atomic<uint64_t> serial{0};
    auto tmp = active;
    tmp += std::format(".{}.{}.tmp", _getpid(), serial++);
    std::ofstream out(tmp, std::ios::binary);
    if (!out)
        return false;
    out.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
    out.close();
    std::error_code ec;
    if (out) {
        auto saved = tmp, previous = active;
        saved += ".old";
        previous += ".previous";
        // Best effort. A concurrent replacement can lose a cache hit, never bypass validation.
        if (std::filesystem::copy_file(active, saved, ec)) {
            std::filesystem::rename(saved, previous, ec);
            if (ec)
                std::filesystem::remove(saved, ec);
        }
        std::filesystem::rename(tmp, active, ec);
        if (!ec)
            return true;
    }
    std::filesystem::remove(tmp, ec);
    return false;
}

std::optional<CompiledProgram> decode(const std::vector<uint8_t>& blob, const std::string& key,
                                      const std::filesystem::path& source, bool packaged) {
    if (blob.size() < sizeof(kMagic))
        return std::nullopt;
    Reader r{blob.data(), blob.data() + blob.size()};
    char magic[4];
    for (char& c : magic) c = static_cast<char>(r.get<uint8_t>());
    if (!r.ok || std::memcmp(magic, kMagic, 4) != 0) return std::nullopt;
    // NSC2: the first u32 after the magic bounds the complete, independently readable release image.
    const uint32_t portable = r.get<uint32_t>();
    if (r.str() != key) return std::nullopt;
    CompiledProgram program;
    const uint32_t entries = r.get<uint32_t>();
    if (entries == 0 || entries > 3)
        return std::nullopt;
    for (uint32_t i = 0; i < entries && r.ok; ++i) {
        CompiledEntryPoint e;
        e.name = r.str();
        e.stage = static_cast<ShaderStage>(r.get<uint32_t>());
        for (uint32_t& g : e.threadGroupSize) g = r.get<uint32_t>();
        e.dxil = r.bytes();
        program.entryPoints.push_back(std::move(e));
    }
    program.layoutJson = r.str();
    if (!r.ok || static_cast<size_t>(r.p - blob.data()) != portable)
        return std::nullopt;
    if (packaged) {
        if (r.p != r.end)
            return std::nullopt;
        return program;
    }
    const uint32_t deps = r.get<uint32_t>();
    if (deps == 0)
        return std::nullopt;
    for (uint32_t i = 0; i < deps && r.ok; ++i) {
        const std::string path = r.str();
        const uint64_t hash = r.get<uint64_t>();
        const std::filesystem::path dep(std::u8string(path.begin(), path.end()));
        // A project may have introduced an override since the cache was written. The old file can still exist
        // unchanged.
        if (i == 0 && dep.lexically_normal() != source.lexically_normal())
            return std::nullopt;
        uint64_t now = 0;
        if (!fileHash(dep, now) || now != hash)
            return std::nullopt;
        program.dependencies.push_back(dep);
    }
    if (!r.ok || r.p != r.end)
        return std::nullopt;
    return program;
}

}  // namespace

std::optional<CompiledProgram> ShaderCache::load(const std::string& key, const std::filesystem::path& source,
                                                 const std::function<bool(const CompiledProgram&)>& accepts) const {
    const std::string name = entryName(key);
    if (archive_) {
        auto bytes = archive_->read("shadercache/" + name);
        if (!bytes)
            return std::nullopt;
        return decode(bytes.value(), key, source, true);
    }
    if (dir_.empty())
        return std::nullopt;
    const auto active = dir_ / name;
    for (const bool previous : {false, true}) {
        auto file = active;
        if (previous)
            file += ".previous";
        std::ifstream in(file, std::ios::binary);
        if (!in)
            continue;
        const std::vector<uint8_t> blob{std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
        in.close();
        auto program = decode(blob, key, source, false);
        if (!program || !accepts(*program))
            continue;
        // Restore the validated bytes verbatim. Rehashing here could bind a concurrent edit to the old DXIL.
        if (!previous || publish(active, blob))
            return program;
    }
    return std::nullopt;
}

void ShaderCache::store(const std::string& key, const CompiledProgram& program,
                        std::filesystem::file_time_type started) const {
    if (archive_ || dir_.empty()) return;
    Writer w;
    w.raw(kMagic, 4);
    w.put<uint32_t>(0);
    w.str(key);
    w.put<uint32_t>(static_cast<uint32_t>(program.entryPoints.size()));
    for (const CompiledEntryPoint& e : program.entryPoints) {
        w.str(e.name);
        w.put<uint32_t>(static_cast<uint32_t>(e.stage));
        for (uint32_t g : e.threadGroupSize) w.put<uint32_t>(g);
        w.put<uint32_t>(static_cast<uint32_t>(e.dxil.size()));
        w.raw(e.dxil.data(), e.dxil.size());
    }
    w.str(program.layoutJson);
    const auto portable = static_cast<uint32_t>(w.bytes.size());
    std::memcpy(w.bytes.data() + sizeof(kMagic), &portable, sizeof(portable));
    // Only local readers need the private dependency paths and their hashes.
    w.put<uint32_t>(static_cast<uint32_t>(program.dependencies.size()));
    for (const auto& dep : program.dependencies) {
        const std::u8string u8 = dep.u8string();
        uint64_t hash = 0;
        // Skip caching when a dependency changed during compilation or promotion.
        std::error_code stampError;
        if (!fileHash(dep, hash) || std::filesystem::last_write_time(dep, stampError) > started || stampError)
            return;
        w.str(std::string(u8.begin(), u8.end()));
        w.put<uint64_t>(hash);
    }
    std::error_code ec;
    std::filesystem::create_directories(dir_, ec);
    if (!ec)
        publish(dir_ / entryName(key), w.bytes);
}

void ShaderCache::record(const std::string& line) {
    if (archive_ || dir_.empty()) return;
    std::lock_guard lock(mutex_);
    if (!manifestRead_) {
        manifestRead_ = true;
        std::ifstream in(dir_ / "pipelines.txt");
        for (std::string l; std::getline(in, l);) recorded_.push_back(l);
    }
    for (const std::string& l : recorded_) {
        if (l == line) return;
    }
    recorded_.push_back(line);
    std::error_code ec;
    std::filesystem::create_directories(dir_, ec);
    std::ofstream out(dir_ / "pipelines.txt", std::ios::app);
    out << line << "\n";
}

std::vector<std::string> ShaderCache::manifest() const {
    std::vector<std::string> lines;
    std::string text;
    if (archive_) {
        auto bytes = archive_->read("shadercache/pipelines.txt");
        if (!bytes) return lines;
        text.assign(bytes.value().begin(), bytes.value().end());
    } else {
        if (dir_.empty()) return lines;
        std::ifstream in(dir_ / "pipelines.txt");
        if (!in) return lines;
        std::stringstream ss;
        ss << in.rdbuf();
        text = ss.str();
    }
    std::stringstream ss(text);
    for (std::string l; std::getline(ss, l);) {
        if (!l.empty() && l.back() == '\r') l.pop_back();
        if (!l.empty()) lines.push_back(l);
    }
    return lines;
}

}  // namespace nova::gpu
