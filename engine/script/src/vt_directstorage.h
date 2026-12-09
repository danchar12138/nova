#pragma once

// DirectStorage path of the virtual texture page streaming (Q9): the runtime reads BC7 tiles of a container file straight into regions of the
// page pool texture. dstorage.dll is loaded at run time; without it create() returns null and the CPU path runs.

#include <cstdint>
#include <filesystem>
#include <memory>
#include <vector>

struct ID3D12Device;
struct ID3D12Resource;

namespace nova::script::api {

class VtDirect {
public:
    struct Done {
        uint32_t tag;
        bool ok;
    };

    static std::unique_ptr<VtDirect> create(ID3D12Device* device, const std::filesystem::path& file);
    ~VtDirect();

    /// Queues the read of the tile stored at `fileOffset` (`bytes`) into the 144 x 144 texel region at (destX, destY) of `pool`.
    bool enqueue(uint64_t fileOffset, uint32_t bytes, ID3D12Resource* pool, uint32_t destX, uint32_t destY, uint32_t tag);
    void submit();
    void poll(std::vector<Done>& done);
    uint32_t inflight() const;

private:
    VtDirect();
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::script::api
