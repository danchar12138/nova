#pragma once

// Native virtual texture API as seen by scripts (see gpu_api.h for the annotation rules). The container format is in nova/asset/vtex.h;
// lib/nova/render/vtex.ts owns the GPU side (page pool, page table, feedback) and decides which pages to load.

#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::script::api {

// @struct
struct VtBakeResult {
    std::string path;       // the container written (the name carries a hash of the sources)
    uint32_t textures = 0;
    double bytes = 0;
    double seconds = 0;
    bool cached = false;
};

// @struct
struct VtOpenInfo {
    uint32_t id = 0;
    uint32_t textureCount = 0;
    double fileBytes = 0;
};

// @struct
struct VtPageLoad {
    uint32_t slot = 0;      // the pool tile whose data arrived
};

// @fn
/// Bakes project image files in order. One usage (color, data or normal) and wrap flag per file; quality 0..2.
Result<VtBakeResult> vtBake(const std::string& path, const std::vector<std::string>& files,
                            const std::vector<std::string>& usages, const std::vector<uint32_t>& wraps,
                            uint32_t quality);

// @fn
/// Opens a container; the directory is read into memory.
Result<VtOpenInfo> vtOpen(const std::string& path);

// @fn
/// The directory of an opened container: 64 bytes per texture (width, height, flags, pagedLevels, tailOffset, pageOffset, pageCount ...).
Result<std::vector<uint8_t>> vtDirectory(uint32_t id);

// @fn
/// The always resident tail of a texture: the 7 mip levels (64x64 down to 1x1) of a BC7 texture, 5488 bytes.
Result<std::vector<uint8_t>> vtTail(uint32_t id, uint32_t texture);

// @fn
/// Picks how pages reach the pool texture: "auto" (DirectStorage when it is available, else the CPU), "directstorage" or "cpu". Returns the backend in use.
/// Call before the first vtLoadPages.
Result<std::string> vtSetBackend(uint32_t id, const std::string& backend, uint64_t poolTexture);

// @fn
/// Starts loading pages (asynchronously) into tiles of the BC7 pool texture. `requests` holds five numbers per page: texture, level, page x, page y, pool tile.
/// Tile t sits at texel ((t % tilesPerRow) * 144, (t / tilesPerRow) * 144). Completed pages are reported by vtPoll.
Result<void> vtLoadPages(uint32_t id, uint64_t poolTexture, uint32_t tilesPerRow, const std::vector<uint32_t>& requests);

// @fn
/// Pages whose data reached the pool since the last call (at most `maxPages`); the uploads (through the staging texture) are recorded into the frame.
Result<std::vector<VtPageLoad>> vtPoll(uint32_t id, uint32_t maxPages, uint64_t stagingTexture);

// @fn
/// Number of page loads that were requested and not yet reported by vtPoll.
uint32_t vtPending(uint32_t id);

// @fn
/// Releases a container.
Result<void> vtClose(uint32_t id);

}  // namespace nova::script::api
