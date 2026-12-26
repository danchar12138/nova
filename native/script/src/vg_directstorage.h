#pragma once

// DirectStorage path of the virtualized geometry page streaming: the runtime reads (and GDeflate decompresses, on the GPU when it can) pages of
// a container file straight into the page pool buffer. dstorage.dll is loaded at run time; without it create() returns null and the CPU path runs.

#include <cstdint>
#include <filesystem>
#include <memory>
#include <vector>

#include "nova/asset/vgeo.h"

struct ID3D12Device;
struct ID3D12Resource;

namespace nova::script::api {

class VgDirect {
public:
    struct Done {
        uint32_t tag;
        bool ok;
    };

    static std::unique_ptr<VgDirect> create(ID3D12Device* device, const std::filesystem::path& file);
    ~VgDirect();

    /// Queues the read of a page into `pool` at `destOffset`; poll() reports `tag` when it is done. False when the queue is full.
    bool enqueue(const asset::VgPageEntry& entry, ID3D12Resource* pool, uint64_t destOffset, uint32_t tag);
    /// Makes the queued requests start (they complete together, as one batch).
    void submit();
    /// Appends the requests that finished since the last call.
    void poll(std::vector<Done>& done);
    uint32_t inflight() const;

private:
    VgDirect();
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::script::api
