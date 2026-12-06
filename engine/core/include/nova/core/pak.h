#pragma once

// Read-only game archive (PLAN P14): `data/game.pak` next to a packaged executable holds the minified script bundle, the shader cache, baked assets and
// the project's data files. Entries are stored raw or zlib deflated. Paths use forward slashes and are relative to the project directory.
//
// File layout: "NPK1" | u32 version (1) | u64 indexOffset | u64 indexSize | u32 count | u32 reserved | data ... | index.
// Index entry: u16 pathLength | path (UTF-8) | u64 offset | u64 size | u64 storedSize | u32 flags (bit 0: zlib) | u32 crc32 of the raw bytes.

#include <cstdint>
#include <filesystem>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

#include "nova/core/result.h"

namespace nova::pak {

class Pak {
public:
    /// Opens an archive and reads its index.
    static Result<std::unique_ptr<Pak>> open(const std::filesystem::path& file);

    bool exists(const std::string& path) const;
    /// The raw bytes of one entry (inflated when stored compressed); the CRC is checked.
    Result<std::vector<uint8_t>> read(const std::string& path) const;
    /// Names directly inside `directory` ("" is the root); sub directories end with "/".
    std::vector<std::string> list(const std::string& directory) const;
    /// Every entry path.
    std::vector<std::string> paths() const;
    const std::filesystem::path& file() const { return file_; }

private:
    struct Entry {
        uint64_t offset = 0, size = 0, stored = 0;
        uint32_t flags = 0, crc = 0;
        std::string name;   // as written in the archive (lookups ignore case, like the file system of the development machine)
    };
    std::filesystem::path file_;
    std::unordered_map<std::string, Entry> entries_;
    mutable std::mutex mutex_;
};

/// The archive of this process (null when the game runs from a project directory, as during development).
Pak* mounted();
/// Makes `pak` the archive of this process.
void mount(std::unique_ptr<Pak> pak);

/// "a\\b/../c" -> "c": the normalized archive path of a project relative path.
std::string normalize(const std::string& path);

}  // namespace nova::pak
