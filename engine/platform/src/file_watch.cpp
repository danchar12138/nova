#include "nova/platform/file_watch.h"

#include <efsw/efsw.hpp>

#include <mutex>

namespace nova::platform {

struct FileWatcher::Impl : efsw::FileWatchListener {
    efsw::FileWatcher watcher;
    std::mutex mutex;
    std::vector<FileChange> queue;
    bool started = false;

    void handleFileAction(efsw::WatchID, const std::string& dir, const std::string& filename, efsw::Action action,
                          const std::string& oldFilename) override {
        FileChange change;
        std::filesystem::path base(dir);
        change.path = (base / filename).lexically_normal();
        switch (action) {
            case efsw::Actions::Add: change.kind = FileChange::Kind::Added; break;
            case efsw::Actions::Delete: change.kind = FileChange::Kind::Removed; break;
            case efsw::Actions::Modified: change.kind = FileChange::Kind::Modified; break;
            case efsw::Actions::Moved:
                change.kind = FileChange::Kind::Moved;
                change.oldPath = (base / oldFilename).lexically_normal();
                break;
            default: return;
        }
        std::lock_guard lock(mutex);
        queue.push_back(std::move(change));
    }
};

FileWatcher::FileWatcher() : impl_(std::make_unique<Impl>()) {}
FileWatcher::~FileWatcher() = default;

bool FileWatcher::watch(const std::filesystem::path& directory, bool recursive) {
    std::error_code ec;
    std::filesystem::path absolute = std::filesystem::absolute(directory, ec);
    efsw::WatchID id = impl_->watcher.addWatch(absolute.string(), impl_.get(), recursive);
    if (id < 0) {
        return false;
    }
    if (!impl_->started) {
        impl_->watcher.watch();
        impl_->started = true;
    }
    return true;
}

std::vector<FileChange> FileWatcher::drain() {
    std::lock_guard lock(impl_->mutex);
    std::vector<FileChange> out;
    out.swap(impl_->queue);
    return out;
}

}  // namespace nova::platform
