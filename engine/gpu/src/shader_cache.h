#pragma once

// Persistent cache of compiled Slang programs. A program is the DXIL of its entry points plus the parameter block
// layout; the key names the shader file, entry points and defines. Three uses:
//   - during development the cache lives in <project>/.nova/shadercache and saves the Slang compile on every start
//   (entries are validated against the content
//     of the source files they were built from, so edits recompile);
//   - the recording run of `nova package` fills a cache directory and a pipeline manifest (every pipeline the game
//   created);
//   - a packaged game reads both from its archive (`shadercache/` entries): no Slang compiler is loaded and no shader
//   source exists on disk.

#include <filesystem>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

#include "nova/core/pak.h"
#include "nova/gpu/shader_compiler.h"

namespace nova::gpu {

class ShaderCache {
public:
    /// `dir` is the writable cache directory (may be empty); `archive` the game archive of a packaged game (may be null).
    ShaderCache(std::filesystem::path dir, pak::Pak* archive) : dir_(std::move(dir)), archive_(archive) {}

    /// Check both local revisions against the current files and import resolution. Packages read only the active image.
    std::optional<CompiledProgram> load(const std::string& key, const std::filesystem::path& source,
                                        const std::function<bool(const CompiledProgram&)>& accepts) const;
    /// Writes a program (no-op without a directory or with an archive).
    void store(const std::string& key, const CompiledProgram& program, std::filesystem::file_time_type started) const;
    /// Appends a line to the pipeline manifest unless it is already there (no-op without a directory or with an archive).
    void record(const std::string& line);
    /// The manifest lines of the archive or the directory.
    std::vector<std::string> manifest() const;

    bool packaged() const { return archive_ != nullptr; }

private:
    std::string entryName(const std::string& key) const;
    std::filesystem::path dir_;
    pak::Pak* archive_;
    std::mutex mutex_;
    std::vector<std::string> recorded_;
    bool manifestRead_ = false;
};

}  // namespace nova::gpu
