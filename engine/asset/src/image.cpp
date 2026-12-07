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

}  // namespace

std::vector<uint8_t> buildMipChainRgba8(const uint8_t* rgba, uint32_t width, uint32_t height, bool srgb, uint32_t* levelCount) {
    const uint32_t levels = mipLevelCount(width, height);
    if (levelCount) *levelCount = levels;
    size_t total = 0;
    for (uint32_t w = width, h = height, i = 0; i < levels; ++i, w = std::max(1u, w >> 1), h = std::max(1u, h >> 1)) total += size_t(w) * h * 4;
    std::vector<uint8_t> out(total);
    std::copy(rgba, rgba + size_t(width) * height * 4, out.begin());
    const auto& table = srgbTable();
    size_t srcOffset = 0;
    uint32_t sw = width, sh = height;
    for (uint32_t level = 1; level < levels; ++level) {
        const uint32_t dw = std::max(1u, sw >> 1), dh = std::max(1u, sh >> 1);
        const size_t dstOffset = srcOffset + size_t(sw) * sh * 4;
        const uint8_t* src = out.data() + srcOffset;
        uint8_t* dst = out.data() + dstOffset;
        for (uint32_t y = 0; y < dh; ++y) {
            const uint32_t y0 = std::min(sh - 1, y * 2), y1 = std::min(sh - 1, y * 2 + 1);
            for (uint32_t x = 0; x < dw; ++x) {
                const uint32_t x0 = std::min(sw - 1, x * 2), x1 = std::min(sw - 1, x * 2 + 1);
                const uint8_t* p[4] = {src + (size_t(y0) * sw + x0) * 4, src + (size_t(y0) * sw + x1) * 4, src + (size_t(y1) * sw + x0) * 4,
                                       src + (size_t(y1) * sw + x1) * 4};
                uint8_t* d = dst + (size_t(y) * dw + x) * 4;
                for (int c = 0; c < 3; ++c) {
                    if (srgb) {
                        const float avg = (table[p[0][c]] + table[p[1][c]] + table[p[2][c]] + table[p[3][c]]) * 0.25f;
                        d[c] = linearToSrgb8(avg);
                    } else {
                        d[c] = static_cast<uint8_t>((p[0][c] + p[1][c] + p[2][c] + p[3][c] + 2) >> 2);
                    }
                }
                d[3] = static_cast<uint8_t>((p[0][3] + p[1][3] + p[2][3] + p[3][3] + 2) >> 2);
            }
        }
        srcOffset = dstOffset;
        sw = dw;
        sh = dh;
    }
    return out;
}

std::vector<uint8_t> buildMipChainNormalRgba8(const uint8_t* rgba, uint32_t width, uint32_t height, uint32_t* levelCount) {
    const uint32_t levels = mipLevelCount(width, height);
    if (levelCount) *levelCount = levels;
    size_t total = 0;
    for (uint32_t w = width, h = height, i = 0; i < levels; ++i, w = std::max(1u, w >> 1), h = std::max(1u, h >> 1)) total += size_t(w) * h * 4;
    std::vector<uint8_t> out(total);
    std::copy(rgba, rgba + size_t(width) * height * 4, out.begin());
    size_t srcOffset = 0;
    uint32_t sw = width, sh = height;
    for (uint32_t level = 1; level < levels; ++level) {
        const uint32_t dw = std::max(1u, sw >> 1), dh = std::max(1u, sh >> 1);
        const size_t dstOffset = srcOffset + size_t(sw) * sh * 4;
        const uint8_t* src = out.data() + srcOffset;
        uint8_t* dst = out.data() + dstOffset;
        for (uint32_t y = 0; y < dh; ++y) {
            const uint32_t y0 = std::min(sh - 1, y * 2), y1 = std::min(sh - 1, y * 2 + 1);
            for (uint32_t x = 0; x < dw; ++x) {
                const uint32_t x0 = std::min(sw - 1, x * 2), x1 = std::min(sw - 1, x * 2 + 1);
                const uint8_t* p[4] = {src + (size_t(y0) * sw + x0) * 4, src + (size_t(y0) * sw + x1) * 4, src + (size_t(y1) * sw + x0) * 4,
                                       src + (size_t(y1) * sw + x1) * 4};
                float v[3] = {0, 0, 0};
                for (const uint8_t* q : p)
                    for (int c = 0; c < 3; ++c) v[c] += static_cast<float>(q[c]) / 255.0f * 2.0f - 1.0f;
                const float length = std::sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
                if (length > 1e-6f) {
                    for (float& c : v) c /= length;
                } else {
                    v[0] = v[1] = 0.0f;
                    v[2] = 1.0f;
                }
                uint8_t* d = dst + (size_t(y) * dw + x) * 4;
                for (int c = 0; c < 3; ++c) d[c] = static_cast<uint8_t>(std::lround(std::clamp((v[c] * 0.5f + 0.5f) * 255.0f, 0.0f, 255.0f)));
                d[3] = 255;
            }
        }
        srcOffset = dstOffset;
        sw = dw;
        sh = dh;
    }
    return out;
}

}  // namespace nova::asset
