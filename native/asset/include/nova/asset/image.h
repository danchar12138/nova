#pragma once

// Image decoding and mip generation for the asset pipeline (PNG, JPG, TGA, BMP, HDR).

#include <cstdint>
#include <filesystem>
#include <span>
#include <vector>

#include "nova/core/result.h"

namespace nova {
class TaskSystem;
}

namespace nova::asset {

/// A decoded image: RGBA8 (`hdr` false) or RGBA32F (`hdr` true), tightly packed, mip 0 only.
struct DecodedImage {
    uint32_t width = 0;
    uint32_t height = 0;
    bool hdr = false;
    std::vector<uint8_t> data;
};

Result<DecodedImage> decodeImageFile(const std::filesystem::path& path);
Result<DecodedImage> decodeImageMemory(std::span<const uint8_t> bytes, const std::string& debugName);

/// Full mip chain of an RGBA8 image (level 0 first, tightly packed levels back to back). `srgb` filters in linear light.
std::vector<uint8_t> buildMipChainRgba8(const uint8_t* rgba, uint32_t width, uint32_t height, bool srgb,
                                        uint32_t* levelCount, TaskSystem* tasks = nullptr);

/// Fit each generated RGBA8 level to mip 0's texture-space area passing the alpha test.
/// Only alpha changes. Threshold in (0,1]. Mirrored edges and clamped edges have the same area.
struct CutoutFilter {
    float alphaTest;
    bool linear;
    bool repeatU;
    bool repeatV;
};
std::vector<uint8_t> buildCutoutMipChainRgba8(const uint8_t* rgba, uint32_t width, uint32_t height, bool srgb,
                                              CutoutFilter filter, uint32_t* levelCount);

/// Full mip chain of a tangent-space normal map: each level averages the decoded vectors and renormalises them, so that
/// a map that drops the z channel (BC5, z rebuilt as sqrt(1 - x^2 - y^2)) still gives the direction the shader would
/// normalise to. Level 0 is copied unchanged.
std::vector<uint8_t> buildMipChainNormalRgba8(const uint8_t* rgba, uint32_t width, uint32_t height,
                                              uint32_t* levelCount, TaskSystem* tasks = nullptr);

// Private normal-slot upload. Alpha stores RMS tangent deviation, never source opacity.
std::vector<uint8_t> buildNormalFootprint(const uint8_t* rgba, uint32_t width, uint32_t height, bool normalize,
                                          bool directional = false, TaskSystem* tasks = nullptr);

/// BC5 level zero to RGBA8 auxiliary levels starting at mip one. RG direction, B tangent RMS, A reserved.
std::vector<uint8_t> buildBc5Footprint(const uint8_t* blocks, uint32_t width, uint32_t height,
                                       TaskSystem* tasks = nullptr);

/// Number of levels of a full chain for the given size.
uint32_t mipLevelCount(uint32_t width, uint32_t height);

}  // namespace nova::asset
