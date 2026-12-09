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
/// Bakes virtual textures into one container under <project>/.nova/: texture i of the container is source i, except that a procedural source
/// makes three consecutive textures (colour, normal, ORM). Skips the work when the container for these sources exists. The arrays have one element
/// per source: `kinds` is "image" (the file `files[i]`: a PNG/JPG/TGA/BMP with power of two sides from 128 to 32768 texels, `usages[i]` is "color"
/// (sRGB), "data" (linear) or "normal") or a procedural material (stone, brick, wood, metal, moss, sand, tile, lava, snow; `seeds`, `widths` and
/// `heights` in texels), `wraps[i]` 1 = the texture repeats (page borders wrap around). `quality` is the BC7 encoder quality 0..2 (0 is fastest).
Result<VtBakeResult> vtBake(const std::string& path, const std::vector<std::string>& kinds, const std::vector<std::string>& files, const std::vector<std::string>& usages,
                            const std::vector<uint32_t>& seeds, const std::vector<uint32_t>& widths, const std::vector<uint32_t>& heights, const std::vector<uint32_t>& wraps,
                            uint32_t quality);

// @fn
/// The pixels of a procedural material (the same ones `vtBake` bakes) as RGBA8, width x height x 4 bytes: `part` is "color" (sRGB), "normal" or "orm".
/// For resident (non virtual) textures of the same content: the reference the virtual textures are compared with.
Result<std::vector<uint8_t>> vtProceduralImage(const std::string& kind, uint32_t seed, uint32_t width, uint32_t height, const std::string& part);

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
