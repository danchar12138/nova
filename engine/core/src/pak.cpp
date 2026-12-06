#include "nova/core/pak.h"

#include <algorithm>
#include <array>
#include <cstring>
#include <fstream>
#include <set>

#include "nova/core/error_codes.h"
#include "stb_image.h"

namespace nova::pak {

namespace {

std::unique_ptr<Pak> g_mounted;

uint32_t crc32(const uint8_t* data, size_t size) {
    static const auto table = [] {
        std::array<uint32_t, 256> t{};
        for (uint32_t i = 0; i < 256; ++i) {
            uint32_t c = i;
            for (int k = 0; k < 8; ++k) c = (c & 1) ? 0xEDB88320u ^ (c >> 1) : c >> 1;
            t[i] = c;
        }
        return t;
    }();
    uint32_t c = 0xFFFFFFFFu;
    for (size_t i = 0; i < size; ++i) c = table[(c ^ data[i]) & 0xFF] ^ (c >> 8);
    return c ^ 0xFFFFFFFFu;
}

template <typename T>
T take(const uint8_t*& p) {
    T v;
    std::memcpy(&v, p, sizeof(T));
    p += sizeof(T);
    return v;
}

}  // namespace

namespace {
std::string fold(const std::string& s) {
    std::string out = s;
    for (char& c : out) c = (c >= 'A' && c <= 'Z') ? static_cast<char>(c - 'A' + 'a') : c;
    return out;
}
}  // namespace

std::string normalize(const std::string& path) {
    std::vector<std::string> parts;
    std::string current;
    auto flush = [&] {
        if (current == "..") {
            if (!parts.empty()) parts.pop_back();
        } else if (!current.empty() && current != ".") {
            parts.push_back(current);
        }
        current.clear();
    };
    for (char ch : path) {
        if (ch == '/' || ch == '\\') flush();
        else current.push_back(ch);
    }
    flush();
    std::string out;
    for (size_t i = 0; i < parts.size(); ++i) out += (i ? "/" : "") + parts[i];
    return out;
}

Result<std::unique_ptr<Pak>> Pak::open(const std::filesystem::path& file) {
    std::ifstream in(file, std::ios::binary);
    if (!in) return makeError(err::IO_1, "cannot open the game archive " + file.string());
    uint8_t header[32];
    in.read(reinterpret_cast<char*>(header), sizeof header);
    if (!in || std::memcmp(header, "NPK1", 4) != 0) return makeError(err::IO_1, "not a game archive (bad magic): " + file.string());
    const uint8_t* p = header + 4;
    const uint32_t version = take<uint32_t>(p);
    const uint64_t indexOffset = take<uint64_t>(p), indexSize = take<uint64_t>(p);
    const uint32_t count = take<uint32_t>(p);
    if (version != 1) return makeError(err::IO_1, "unsupported game archive version in " + file.string());
    std::vector<uint8_t> index(indexSize);
    in.seekg(static_cast<std::streamoff>(indexOffset));
    in.read(reinterpret_cast<char*>(index.data()), static_cast<std::streamsize>(indexSize));
    if (!in) return makeError(err::IO_1, "the game archive index is truncated: " + file.string());
    auto pak = std::unique_ptr<Pak>(new Pak());
    pak->file_ = file;
    const uint8_t* q = index.data();
    const uint8_t* end = index.data() + index.size();
    for (uint32_t i = 0; i < count; ++i) {
        if (q + 2 > end) return makeError(err::IO_1, "the game archive index is corrupt: " + file.string());
        const uint16_t len = take<uint16_t>(q);
        if (q + len + 32 > end) return makeError(err::IO_1, "the game archive index is corrupt: " + file.string());
        std::string name(reinterpret_cast<const char*>(q), len);
        q += len;
        Entry e;
        e.offset = take<uint64_t>(q);
        e.size = take<uint64_t>(q);
        e.stored = take<uint64_t>(q);
        e.flags = take<uint32_t>(q);
        e.crc = take<uint32_t>(q);
        e.name = name;
        pak->entries_[fold(name)] = e;
    }
    return pak;
}

bool Pak::exists(const std::string& path) const { return entries_.contains(fold(normalize(path))); }

Result<std::vector<uint8_t>> Pak::read(const std::string& path) const {
    const std::string key = normalize(path);
    auto it = entries_.find(fold(key));
    if (it == entries_.end()) return makeError(err::IO_1, "\"" + key + "\" is not in the game archive");
    const Entry& e = it->second;
    std::vector<uint8_t> stored(e.stored);
    {
        std::lock_guard lock(mutex_);
        std::ifstream in(file_, std::ios::binary);
        in.seekg(static_cast<std::streamoff>(e.offset));
        in.read(reinterpret_cast<char*>(stored.data()), static_cast<std::streamsize>(e.stored));
        if (!in) return makeError(err::IO_1, "cannot read \"" + key + "\" from the game archive");
    }
    std::vector<uint8_t> raw;
    if (e.flags & 1) {
        raw.resize(e.size);
        const int got = stbi_zlib_decode_buffer(reinterpret_cast<char*>(raw.data()), static_cast<int>(raw.size()), reinterpret_cast<const char*>(stored.data()),
                                                static_cast<int>(stored.size()));
        if (got < 0 || static_cast<uint64_t>(got) != e.size) return makeError(err::IO_1, "\"" + key + "\" is corrupt in the game archive (inflate failed)");
    } else {
        raw = std::move(stored);
    }
    if (crc32(raw.data(), raw.size()) != e.crc) return makeError(err::IO_1, "\"" + key + "\" is corrupt in the game archive (checksum mismatch)");
    return raw;
}

std::vector<std::string> Pak::list(const std::string& directory) const {
    std::string prefix = fold(normalize(directory));
    if (!prefix.empty()) prefix += "/";
    std::set<std::string> names;
    for (const auto& [folded, entry] : entries_) {
        if (folded.rfind(prefix, 0) != 0) continue;
        const std::string rest = entry.name.substr(prefix.size());
        const size_t slash = rest.find('/');
        names.insert(slash == std::string::npos ? rest : rest.substr(0, slash + 1));
    }
    return {names.begin(), names.end()};
}

std::vector<std::string> Pak::paths() const {
    std::vector<std::string> out;
    for (const auto& [folded, entry] : entries_) out.push_back(entry.name);
    std::sort(out.begin(), out.end());
    return out;
}

Pak* mounted() { return g_mounted.get(); }

void mount(std::unique_ptr<Pak> pak) { g_mounted = std::move(pak); }

}  // namespace nova::pak
