#pragma once

// Native file-system and asset API as seen by scripts (see gpu_api.h for the annotation rules). Paths are relative to
// the project directory; absolute paths must lie inside the sandbox (project directory and user data). Writes are
// limited to <project>/.nova/ and <project>/saves/.

#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::script::api {

// @struct
struct ImageData {
    uint32_t width = 0;     // texels
    uint32_t height = 0;    // texels
    bool hdr = false;       // true: RGBA32F, false: RGBA8
    std::vector<uint8_t> data;
};

// @struct
struct CookedImage {
    uint32_t width = 0;     // texels
    uint32_t height = 0;    // texels
    uint32_t levels = 1;    // mip levels in `data`
    std::string format;     // "bc7", "bc5", "bc4", or "rgba8" (only imageCutout returns the RGBA8 pixels)
    bool srgb = false;
    std::vector<uint8_t> data;  // the whole mip chain, level 0 first (BC blocks or RGBA8)
};

// @struct
struct AssetResult {
    uint32_t ticket = 0;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t levels = 1;
    std::string format;
    std::vector<uint8_t> data;
    std::vector<uint8_t> directions;
};

// @fn
/// Queue file IO and cooking. Modes: model, decode or image. Capture options before returning.
uint32_t assetSubmit(const std::string& path, const std::string& mode, double scale, bool compress, bool srgb,
                     const std::string& format);

// @fn
/// Ordered completion. Wait only for deterministic frames. Zero ticket while pending. Failures consume the matching
/// request.
Result<AssetResult> assetPoll(uint32_t ticket, bool wait);

// @fn
/// Reads a whole file.
Result<std::vector<uint8_t>> fsRead(const std::string& path);

// @fn
/// True when the path exists (and is inside the sandbox).
bool fsExists(const std::string& path);

// @fn
/// Publishes closed bytes under .nova/ or saves/, creating directories. Set overwrite=false to refuse an existing file.
Result<void> fsWrite(const std::string& path, std::span<const uint8_t> data, bool overwrite);

// @fn
/// Names of the entries of a directory (directories end with '/').
Result<std::vector<std::string>> fsList(const std::string& path);

// @fn
/// Encodes top-down RGBA8 bytes as PNG. rowPitch is the distance in bytes between row starts.
Result<std::vector<uint8_t>> imageEncodePng(std::span<const uint8_t> rgba, uint32_t width, uint32_t height,
                                            uint32_t rowPitch);

// @fn
/// Decodes a PNG, JPG, TGA, BMP or HDR file to RGBA8 (HDR files to RGBA32F), without mips.
Result<ImageData> imageDecode(const std::string& path);

// @fn
/// Decodes an image file and cooks it for the GPU: a full mip chain in a block-compressed format (BC7 colour and data, BC5 normals,
/// BC4 masks) when the image qualifies, cached under <project>/.nova/cache by content hash. `use` is "color", "data", "normal" or
/// "mask"; `format` is "auto" (policy: both sides at least 256 and multiples of 4), "rgba8" (no compression) or "bc7"/"bc5"/"bc4".
/// A result with format "rgba8" and no data means the image is not compressed: load it with imageDecode.
Result<CookedImage> imageCook(const std::string& path, const std::string& use, bool srgb, const std::string& format);

// @fn
/// RGBA8 level zero to a full linear, srgb or normal chain. Linear/normal -rms writes tangent RMS to alpha,
/// -tensor also appends RG8 direction levels from mip one. bc5-tensor takes BC5 level zero instead and
/// returns RGBA8 from mip one (direction RG, RMS B, reserved A), without replacing the source mips.
Result<std::vector<uint8_t>> imageMipChain(std::span<const uint8_t> rgba, uint32_t width, uint32_t height, const std::string& filter);

// @fn
/// Generate RGBA8 or BC7 levels targeting mip 0 alpha coverage for point or bilinear filtering. Threshold in (0,1].
Result<CookedImage> imageCutout(std::span<const uint8_t> rgba, uint32_t width, uint32_t height, bool srgb,
                                const std::string& format, float alphaTest, bool linear, bool repeatU, bool repeatV);

// @fn
/// Cooks RGBA8 pixels from memory (no mips, tightly packed) like imageCook does for a file; not cached.
Result<CookedImage> imageCompress(std::span<const uint8_t> rgba, uint32_t width, uint32_t height, const std::string& use, bool srgb, const std::string& format);

// @fn
/// Cooks a glTF/GLB file into the baked format (cached by content hash under <project>/.nova/cache) and returns the
/// path of the baked file. `scale` multiplies the model (1 = as authored, meters). `compress` false keeps the textures RGBA8
/// (otherwise they are block-compressed when they qualify, unless nova.json sets `assets.compressTextures` to false).
Result<std::string> assetCook(const std::string& path, double scale, bool compress);

}  // namespace nova::script::api
