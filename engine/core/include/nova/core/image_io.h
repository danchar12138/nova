#pragma once

// Image output for screenshots: PNG (8-bit RGBA) and EXR (16-bit float RGBA, uncompressed; see ADR 0003).

#include <cstdint>
#include <filesystem>

#include "nova/core/result.h"

namespace nova {

/// Writes tightly packed R,G,B,A bytes (rowPitchBytes apart) as a PNG file. Creates parent directories.
Result<void> writePng(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint8_t* rgba,
                      uint32_t rowPitchBytes);

/// Writes interleaved R,G,B,A IEEE half floats (rowPitchBytes apart) as a single-part, uncompressed scanline EXR.
Result<void> writeExrHalf(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint16_t* rgba,
                          uint32_t rowPitchBytes);

/// IEEE half -> float, used to derive display-referred PNG pixels from HDR data.
float halfToFloat(uint16_t half);

}  // namespace nova
