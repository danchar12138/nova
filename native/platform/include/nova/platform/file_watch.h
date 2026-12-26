#pragma once

// Directory watching on top of efsw. Changes are queued from efsw's thread and collected on the caller's thread with
// drain(), so hot reload code stays single-threaded.

#include <filesystem>
#include <memory>
#include <vector>

namespace nova::platform {

struct FileChange {
    enum class Kind { Added, Removed, Modified, Moved };
    Kind kind;
    std::filesystem::path path;      // absolute path of the changed file
    std::filesystem::path oldPath;   // previous path for Moved
};

class FileWatcher {
public:
    FileWatcher();
    ~FileWatcher();
    FileWatcher(const FileWatcher&) = delete;
    FileWatcher& operator=(const FileWatcher&) = delete;

    /// Starts watching a directory tree. Returns false if the directory cannot be watched.
    bool watch(const std::filesystem::path& directory, bool recursive = true);

    /// Returns and clears the changes queued since the last call.
    std::vector<FileChange> drain();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::platform
