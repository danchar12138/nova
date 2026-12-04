#pragma once

// Native file-system and asset API as seen by scripts (see gpu_api.h for the annotation rules). Paths are relative to the
// project directory; absolute paths must lie inside the sandbox (project directory, engine library, cache). Writes are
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

// @fn
/// Reads a whole file.
Result<std::vector<uint8_t>> fsRead(const std::string& path);

// @fn
/// True when the path exists (and is inside the sandbox).
bool fsExists(const std::string& path);

// @fn
/// Writes a file under <project>/.nova/ or <project>/saves/, creating directories.
Result<void> fsWrite(const std::string& path, std::span<const uint8_t> data);

// @fn
/// Names of the entries of a directory (directories end with '/').
Result<std::vector<std::string>> fsList(const std::string& path);

// @fn
/// Decodes a PNG, JPG, TGA, BMP or HDR file to RGBA8 (HDR files to RGBA32F), without mips.
Result<ImageData> imageDecode(const std::string& path);

// @fn
/// Cooks a glTF/GLB file into the baked format (cached by content hash under <project>/.nova/cache) and returns the
/// path of the baked file. `scale` multiplies the model (1 = as authored, meters).
Result<std::string> assetCook(const std::string& path, double scale);

}  // namespace nova::script::api
