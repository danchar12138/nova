#pragma once

// Image output for screenshots: PNG (8-bit RGBA) and EXR .

#include <array>
#include <cstdint>
#include <filesystem>
#include <mutex>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova {

/// Encodes top-down RGBA8 rows without changing alpha or color space.
Result<std::vector<uint8_t>> encodePng(uint32_t width, uint32_t height, const uint8_t* rgba, uint32_t rowPitchBytes);

struct PngTiming {
    uint64_t encodeNs = 0, writeNs = 0, sharedBytes = 0, shared = 0, skipped = 0;
};

/// A bounded shortlist of closed PNGs owned by one capture. Only byte-equal frames may share storage.
class PngStore {
public:
    Result<void> publish(const std::filesystem::path& path, std::span<const uint8_t> png, PngTiming& timing);

private:
    std::array<std::mutex, 64> locks_;
    std::vector<std::filesystem::path> files_{2048};
};

/// Writes tightly packed R,G,B,A bytes (rowPitchBytes apart) as a PNG file. Creates parent directories.
Result<void> writePng(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint8_t* rgba,
                      uint32_t rowPitchBytes, PngTiming* timing = nullptr, PngStore* store = nullptr);

/// Writes an HDR10 screenshot: `rgb10a2` holds R10G10B10A2 pixels (R in the low bits, ST.2084 PQ code values of Rec.2020 RGB, as scanned out by an HDR10 swap chain),
/// rowPitchBytes apart. The result is a 16-bit RGB PNG (each 10-bit code expanded to 16 bits by bit replication, so full scale stays full scale) with a
/// `cICP` chunk (primaries 9 = BT.2020, transfer 16 = PQ, matrix 0, full range), which HDR aware viewers use to show it correctly.
Result<void> writePngHdr10(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint32_t* rgb10a2, uint32_t rowPitchBytes);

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

/// Accumulates labeled thumbnails in capture order. Only the final grid stays resident.
class ContactSheet {
public:
    explicit ContactSheet(uint64_t count) : count_(count) {}
    Result<void> append(const Image& source, const std::string& label);
    Result<void> write(const std::filesystem::path& out) const;

private:
    uint64_t count_, next_ = 0;
    uint32_t columns_ = 1, cellWidth_ = 0, cellHeight_ = 0;
    Image grid_;
};

/// File-backed capture jobs load only one source at a time.
Result<void> writeContactSheet(const std::filesystem::path& out, const std::vector<ContactCell>& cells);

/// IEEE half -> float, used to derive display-referred PNG pixels from HDR data.
float halfToFloat(uint16_t half);

}  // namespace nova
