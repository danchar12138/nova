#pragma once

// Image output for screenshots: PNG (8-bit RGBA) and EXR (16-bit float RGBA, uncompressed; see ADR 0003).

#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova {

/// Writes tightly packed R,G,B,A bytes (rowPitchBytes apart) as a PNG file. Creates parent directories.
Result<void> writePng(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint8_t* rgba,
                      uint32_t rowPitchBytes);

/// Writes interleaved R,G,B,A IEEE half floats (rowPitchBytes apart) as a single-part, uncompressed scanline EXR.
Result<void> writeExrHalf(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint16_t* rgba,
                          uint32_t rowPitchBytes);

/// Decoded 8-bit RGBA image.
struct Image {
    uint32_t width = 0;
    uint32_t height = 0;
    std::vector<uint8_t> rgba;   // width * height * 4 bytes
};

/// Reads a PNG file as RGBA8.
Result<Image> readPng(const std::filesystem::path& path);

struct ContactCell {
    std::filesystem::path png;
    std::string label;           // drawn in the top-left corner of the cell, e.g. "F120"
};

/// Arranges the images in a grid (`columns` per row, each scaled to `cellWidth` pixels wide, aspect kept), writes a
/// label on each cell and saves the result as a PNG (PLAN section 8.4).
Result<void> writeContactSheet(const std::filesystem::path& out, const std::vector<ContactCell>& cells, uint32_t columns,
                               uint32_t cellWidth);

/// IEEE half -> float, used to derive display-referred PNG pixels from HDR data.
float halfToFloat(uint16_t half);

}  // namespace nova
