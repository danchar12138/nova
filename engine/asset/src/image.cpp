#include "nova/asset/image.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <format>
#include <fstream>

#define STB_IMAGE_STATIC
#define STB_IMAGE_IMPLEMENTATION
#define STBI_WINDOWS_UTF8
#pragma warning(push)
#pragma warning(disable : 4505 4100 4244 4127 4456 4701 4702 4996 4267 4310)  // third-party code
#include <stb_image.h>
#pragma warning(pop)

namespace nova::asset {

Result<DecodedImage> decodeImageMemory(std::span<const uint8_t> bytes, const std::string& debugName) {
    int w = 0, h = 0, comp = 0;
    DecodedImage out;
    const bool isHdr = stbi_is_hdr_from_memory(bytes.data(), static_cast<int>(bytes.size())) != 0;
    if (isHdr) {
        float* pixels = stbi_loadf_from_memory(bytes.data(), static_cast<int>(bytes.size()), &w, &h, &comp, 4);
        if (!pixels) return makeError(err::IO_1, std::format("cannot decode HDR image '{}': {}", debugName, stbi_failure_reason()));
        out.hdr = true;
        out.data.assign(reinterpret_cast<uint8_t*>(pixels), reinterpret_cast<uint8_t*>(pixels) + size_t(w) * h * 16);
        stbi_image_free(pixels);
    } else {
        uint8_t* pixels = stbi_load_from_memory(bytes.data(), static_cast<int>(bytes.size()), &w, &h, &comp, 4);
        if (!pixels) return makeError(err::IO_1, std::format("cannot decode image '{}': {}", debugName, stbi_failure_reason()));
        out.data.assign(pixels, pixels + size_t(w) * h * 4);
        stbi_image_free(pixels);
    }
    out.width = static_cast<uint32_t>(w);
    out.height = static_cast<uint32_t>(h);
    return out;
}

Result<DecodedImage> decodeImageFile(const std::filesystem::path& path) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return makeError(err::IO_1, "cannot open image file " + path.string());
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    return decodeImageMemory(bytes, path.string());
}

uint32_t mipLevelCount(uint32_t width, uint32_t height) {
    uint32_t levels = 1;
    uint32_t size = std::max(width, height);
    while (size > 1) {
        size >>= 1;
        ++levels;
    }
    return levels;
}

namespace {

const std::array<float, 256>& srgbTable() {
    static const std::array<float, 256> table = [] {
        std::array<float, 256> t{};
        for (int i = 0; i < 256; ++i) {
            const float c = static_cast<float>(i) / 255.0f;
            t[i] = c <= 0.04045f ? c / 12.92f : std::pow((c + 0.055f) / 1.055f, 2.4f);
        }
        return t;
    }();
    return table;
}

uint8_t linearToSrgb8(float v) {
    v = std::clamp(v, 0.0f, 1.0f);
    const float c = v <= 0.0031308f ? v * 12.92f : 1.055f * std::pow(v, 1.0f / 2.4f) - 0.055f;
    return static_cast<uint8_t>(std::lround(c * 255.0f));
}

// Exact box overlaps in units of 1/destinationWidth. If n = 2m + 1, the
// footprint of pixel i spans [2i + i/m, 2i + 2 + (i+1)/m]. No edge is lost.
struct Footprint {
    uint32_t count;
    uint32_t weight[3];
};

Footprint footprint(uint32_t n, uint32_t i) {
    if (n == 1) return {1, {1, 0, 0}};
    if ((n & 1u) == 0) return {2, {1, 1, 0}};
    const uint32_t m = n / 2;
    return {3, {m - i, m, i + 1}};
}

template <bool Normal, bool Srgb>
void reduceLevel(const uint8_t* src, uint32_t sw, uint32_t sh, uint8_t* dst, uint32_t dw, uint32_t dh) {
    const auto& table = srgbTable();
    const double total = double(sw % 2 ? sw : 2) * (sh % 2 ? sh : 2);
    for (uint32_t y = 0; y < dh; ++y) {
        const auto fy = footprint(sh, y);
        for (uint32_t x = 0; x < dw; ++x) {
            const auto fx = footprint(sw, x);
            double sum[4]{};
            for (uint32_t j = 0; j < fy.count; ++j) {
                const uint8_t* row = src + (size_t(2 * y + j) * sw + 2 * x) * 4;
                for (uint32_t i = 0; i < fx.count; ++i) {
                    const uint8_t* p = row + i * 4;
                    const double w = double(fx.weight[i]) * fy.weight[j];
                    for (int c = 0; c < 3; ++c) sum[c] += w * (Srgb ? double(table[p[c]]) : double(p[c]));
                    if constexpr (!Normal) sum[3] += w * p[3];
                }
            }
            uint8_t* d = dst + (size_t(y) * dw + x) * 4;
            if constexpr (Normal) {
                for (int c = 0; c < 3; ++c) sum[c] = sum[c] / (127.5 * total) - 1.0;
                const double length = std::sqrt(sum[0] * sum[0] + sum[1] * sum[1] + sum[2] * sum[2]);
                for (int c = 0; c < 3; ++c) {
                    const double v = length > 1e-6 ? sum[c] / length : (c == 2 ? 1.0 : 0.0);
                    d[c] = static_cast<uint8_t>(std::lround((v + 1.0) * 127.5));
                }
                d[3] = 255;
            } else {
                for (int c = 0; c < 4; ++c) {
                    const double avg = sum[c] / total;
                    d[c] = Srgb && c < 3 ? linearToSrgb8(static_cast<float>(avg)) : static_cast<uint8_t>(avg + 0.5);
                }
            }
        }
    }
}

std::vector<uint8_t> buildChain(const uint8_t* rgba, uint32_t width, uint32_t height, bool srgb, bool normal, uint32_t* levelCount) {
    const uint32_t levels = mipLevelCount(width, height);
    if (levelCount) *levelCount = levels;
    size_t total = 0;
    for (uint32_t w = width, h = height, i = 0; i < levels; ++i, w = std::max(1u, w >> 1), h = std::max(1u, h >> 1)) total += size_t(w) * h * 4;
    std::vector<uint8_t> out(total);
    std::copy_n(rgba, size_t(width) * height * 4, out.begin());
    uint8_t* src = out.data();
    for (uint32_t level = 1; level < levels; ++level) {
        uint8_t* dst = src + size_t(width) * height * 4;
        const uint32_t dw = std::max(1u, width >> 1), dh = std::max(1u, height >> 1);
        if (normal) reduceLevel<true, false>(src, width, height, dst, dw, dh);
        else if (srgb) reduceLevel<false, true>(src, width, height, dst, dw, dh);
        else reduceLevel<false, false>(src, width, height, dst, dw, dh);
        src = dst;
        width = dw;
        height = dh;
    }
    return out;
}

}  // namespace

std::vector<uint8_t> buildMipChainRgba8(const uint8_t* rgba, uint32_t width, uint32_t height, bool srgb, uint32_t* levelCount) {
    return buildChain(rgba, width, height, srgb, false, levelCount);
}

std::vector<uint8_t> buildMipChainNormalRgba8(const uint8_t* rgba, uint32_t width, uint32_t height, uint32_t* levelCount) {
    return buildChain(rgba, width, height, false, true, levelCount);
}

}  // namespace nova::asset
