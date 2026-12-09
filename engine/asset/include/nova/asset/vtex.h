#pragma once

// Virtual texture container (NVT1, Q9, ADR 0032): BC7 pages of 128 x 128 texels with an 8 texel border (so the GPU's bilinear and
// anisotropic filters never leave a page), one mip pyramid per texture, plus a small always-resident "tail" (64 x 64 with its own mips) for
// the levels below one page. The pages are the streaming unit: lib/nova/render/vtex.ts decides which pages the screen needs, this file
// only knows how to bake and read them.
//
// File: header (64 B) | directory (one 64 B entry per texture) | per texture: tail, pages. A page is addressed by (level, x, y): pages of
// the finest level first, row by row; `vtPageIndex` gives the running index and the byte offset is `pageOffset + index * kVtPageBytes`.

#include <cstdint>
#include <filesystem>
#include <fstream>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "nova/asset/texture_cook.h"
#include "nova/core/result.h"

namespace nova::asset {

inline constexpr uint32_t kVtInterior = 128;                  // texels of a page that belong to it
inline constexpr uint32_t kVtBorder = 8;                      // texels around the interior copied from the neighbours
inline constexpr uint32_t kVtTile = kVtInterior + 2 * kVtBorder;   // 144: the stored and physical tile
inline constexpr uint32_t kVtTileBlocks = kVtTile / 4;        // 36 BC7 blocks per side
inline constexpr uint32_t kVtRowPitch = 768;                  // bytes per block row of a stored BC7 page: 36 blocks = 576 bytes padded to the 256 byte pitch DirectStorage and D3D12 copies need
inline constexpr uint32_t kVtRowPitchBc5 = 768;               // BC5 (normal maps) has 16 byte blocks like BC7: the same layout
inline constexpr uint32_t kVtPageBytes = kVtTileBlocks * kVtRowPitch;   // 27648 (BC7)
inline constexpr uint32_t kVtTailSize = 64;                   // texels per side of the tail texture (level 0 of its own 7 level chain)
inline constexpr uint32_t kVtTailLevels = 7;
inline constexpr uint32_t kVtTailBytes = 5488;                // BC7 bytes of that chain
inline constexpr uint32_t kVtMaxLevels = 9;                   // paged levels (32768 down to 128)

inline constexpr uint32_t kVtFlagSrgb = 1;    // the colour is sRGB encoded (the shader converts after filtering)
inline constexpr uint32_t kVtFlagWrap = 2;    // the texture repeats (page borders wrap around instead of clamping)
inline constexpr uint32_t kVtFlagBc5 = 4;     // the pages and the tail are BC5 (two channel normal maps: the shader rebuilds z; same block size and layout); otherwise BC7

/// Row pitch, page size and tail size in bytes of a texture with these directory flags.
inline constexpr uint32_t vtRowPitch(uint32_t flags) { return (flags & kVtFlagBc5) != 0 ? kVtRowPitchBc5 : kVtRowPitch; }
inline constexpr uint32_t vtPageBytes(uint32_t flags) { return kVtTileBlocks * vtRowPitch(flags); }
inline constexpr uint32_t vtTailBytes(uint32_t flags) { (void)flags; return kVtTailBytes; }

/// Directory entry of one texture (64 bytes).
struct VtTexture {
    uint32_t width = 0, height = 0;     // texels of level 0 (powers of two, at least 128)
    uint32_t flags = 0;
    uint32_t pagedLevels = 0;           // levels with at least one full page: 0 .. pagedLevels - 1
    uint64_t tailOffset = 0;
    uint64_t pageOffset = 0;
    uint32_t pageCount = 0;
    uint32_t reserved[6] = {};
};
static_assert(sizeof(VtTexture) == 64);

/// Number of levels that have at least one whole page (the smaller side is >= 128 texels there).
uint32_t vtPagedLevels(uint32_t width, uint32_t height);
/// Pages per side of a level.
uint32_t vtLevelPagesX(uint32_t width, uint32_t level);
/// Index of the first page of `level` in the texture's page list.
uint32_t vtLevelStart(uint32_t width, uint32_t height, uint32_t level);
/// Pages of the whole pyramid.
uint32_t vtPageTotal(uint32_t width, uint32_t height);

/// Open container: directory in memory, pages read on demand (thread safe).
class VtFile {
public:
    static Result<std::shared_ptr<VtFile>> open(const std::filesystem::path& path);
    const std::filesystem::path& path() const { return path_; }
    const std::vector<VtTexture>& textures() const { return textures_; }
    /// Reads the BC7 tile of page (level, x, y) of texture `index` (kVtPageBytes bytes).
    Result<void> readPage(uint32_t index, uint32_t level, uint32_t x, uint32_t y, uint8_t* out);
    /// Reads the tail (kVtTailBytes bytes: the 7 mip levels of a 64 x 64 BC7 texture, back to back).
    Result<void> readTail(uint32_t index, uint8_t* out);
    /// Absolute file offset of a page, for readers that bring their own I/O (DirectStorage).
    uint64_t pageOffset(uint32_t index, uint32_t level, uint32_t x, uint32_t y) const;

private:
    std::filesystem::path path_;
    std::vector<VtTexture> textures_;
    std::mutex mutex_;
    std::ifstream file_;
};

/// One texture to bake. `pixels` returns RGBA8 of `width` x `height` (called once, from the baking thread).
struct VtBakeTexture {
    uint32_t width = 0, height = 0;
    uint32_t flags = 0;
    TextureUse use = TextureUse::Color;
    std::function<Result<std::vector<uint8_t>>()> pixels;
};

/// Bakes the textures into one container (written to `path.tmp`, then renamed). `quality` is the BC7 encoder quality (0..2).
Result<void> bakeVtContainer(const std::filesystem::path& path, std::vector<VtBakeTexture> textures, int quality);

/// Procedural tileable PBR material of the given kind ("stone", "brick", "wood", "metal", "moss", "sand", "tile", "lava", "snow"): base colour (sRGB),
/// tangent-space normal and ORM (r occlusion, g roughness, b metalness), each width x height RGBA8. The same (kind, seed, size) always gives the same pixels.
struct ProceduralMaterial {
    std::vector<uint8_t> color, normal, orm;
};
Result<ProceduralMaterial> generateProceduralMaterial(const std::string& kind, uint32_t seed, uint32_t width, uint32_t height);

}  // namespace nova::asset
