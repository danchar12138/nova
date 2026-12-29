#include "nova/asset/image.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <format>
#include <fstream>

#include "nova/asset/bcn.h"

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

template <bool Normal, bool Srgb, bool Variance = false>
void reduceLevel(const uint8_t* src, uint32_t sw, uint32_t sh, uint8_t* dst, uint32_t dw, uint32_t dh,
                 const uint8_t* previous = nullptr, uint8_t* directions = nullptr) {
    const auto& table = srgbTable();
    const double total = double(sw % 2 ? sw : 2) * (sh % 2 ? sh : 2);
    for (uint32_t y = 0; y < dh; ++y) {
        const auto fy = footprint(sh, y);
        for (uint32_t x = 0; x < dw; ++x) {
            const auto fx = footprint(sw, x);
            double sum[6]{};
            for (uint32_t j = 0; j < fy.count; ++j) {
                const uint8_t* row = src + (size_t(2 * y + j) * sw + 2 * x) * 4;
                for (uint32_t i = 0; i < fx.count; ++i) {
                    const uint8_t* p = row + i * 4;
                    const double w = double(fx.weight[i]) * fy.weight[j];
                    for (int c = 0; c < 3; ++c) sum[c] += w * (Srgb ? double(table[p[c]]) : double(p[c]));
                    if constexpr (Variance) {
                        // E[x²+y²] includes the variance inside every contributing child.
                        const double u = 2.0 * p[0] - 255.0, v = 2.0 * p[1] - 255.0;
                        const double trace = p[3] * p[3];
                        sum[3] += w * (u * u + v * v + trace);
                        if (directions) {
                            // Traceless part of the second moment in tangent space. Carry the
                            // child covariance as well as variation between the child means.
                            const auto k = (p - src) / 2;
                            const double xx = previous ? (previous[k] - 128) / 127.0 : 0;
                            const double xy = previous ? (previous[k + 1] - 128) / 127.0 : 0;
                            sum[4] += w * (u * u - v * v + trace * xx);
                            sum[5] += w * (2 * u * v + trace * xy);
                        }
                    } else if constexpr (!Normal)
                        sum[3] += w * p[3];
                }
            }
            uint8_t* d = dst + (size_t(y) * dw + x) * 4;
            if constexpr (Variance) {
                const double u = 2 * sum[0] / total - 255, v = 2 * sum[1] / total - 255;
                const double trace = sum[3] / total - u * u - v * v;
                d[3] = static_cast<uint8_t>(std::lround(std::sqrt(std::clamp(trace, 0.0, 65025.0))));
                if (directions) {
                    const double scale = d[3] ? 127.0 / trace : 0;
                    auto* pair = directions + (size_t(y) * dw + x) * 2;
                    pair[0] = static_cast<uint8_t>(
                        128 + std::lround(std::clamp((sum[4] / total - u * u + v * v) * scale, -127.0, 127.0)));
                    pair[1] = static_cast<uint8_t>(
                        128 + std::lround(std::clamp((sum[5] / total - 2 * u * v) * scale, -127.0, 127.0)));
                }
            }
            if constexpr (Normal) {
                for (int c = 0; c < 3; ++c) sum[c] = sum[c] / (127.5 * total) - 1.0;
                const double length = std::sqrt(sum[0] * sum[0] + sum[1] * sum[1] + sum[2] * sum[2]);
                for (int c = 0; c < 3; ++c) {
                    const double v = length > 1e-6 ? sum[c] / length : (c == 2 ? 1.0 : 0.0);
                    d[c] = static_cast<uint8_t>(std::lround((v + 1.0) * 127.5));
                }
                if constexpr (!Variance)
                    d[3] = 255;
            } else {
                for (int c = 0; c < (Variance ? 3 : 4); ++c) {
                    const double avg = sum[c] / total;
                    d[c] = Srgb && c < 3 ? linearToSrgb8(static_cast<float>(avg)) : static_cast<uint8_t>(avg + 0.5);
                }
            }
        }
    }
}

std::vector<uint8_t> buildChain(const uint8_t* rgba, uint32_t width, uint32_t height, bool srgb, bool normal,
                                uint32_t* levelCount, bool variance = false, bool directional = false,
                                bool bc5 = false) {
    const uint32_t levels = mipLevelCount(width, height);
    if (levelCount) *levelCount = levels;
    size_t total = 0;
    for (uint32_t w = width, h = height, i = 0; i < levels; ++i, w = std::max(1u, w >> 1), h = std::max(1u, h >> 1)) total += size_t(w) * h * 4;
    const size_t extra = directional ? (total - size_t(width) * height * 4) / 2 : 0;
    std::vector<uint8_t> out(total + extra);
    auto* directions = extra ? out.data() + total : nullptr;
    const uint8_t* previous = nullptr;
    if (bc5) {
        // Only tangent XY enters the covariance. Decode directly into the chain's first level.
        bcDecodeLevel(BcFormat::Bc5, rgba, width, height, out.data());
    } else {
        std::copy_n(rgba, size_t(width) * height * 4, out.begin());
    }
    if (variance)
        for (size_t i = 3; i < size_t(width) * height * 4; i += 4) out[i] = 0;
    uint8_t* src = out.data();
    for (uint32_t level = 1; level < levels; ++level) {
        uint8_t* dst = src + size_t(width) * height * 4;
        const uint32_t dw = std::max(1u, width >> 1), dh = std::max(1u, height >> 1);
        if (variance && normal)
            reduceLevel<true, false, true>(src, width, height, dst, dw, dh, previous, directions);
        else if (variance)
            reduceLevel<false, false, true>(src, width, height, dst, dw, dh, previous, directions);
        else if (normal)
            reduceLevel<true, false>(src, width, height, dst, dw, dh);
        else if (srgb) reduceLevel<false, true>(src, width, height, dst, dw, dh);
        else reduceLevel<false, false>(src, width, height, dst, dw, dh);
        if (directions) {
            previous = directions;
            directions += size_t(dw) * dh * 2;
        }
        src = dst;
        width = dw;
        height = dh;
    }
    return out;
}

// Area above zero in a bilinear patch. Split at sign changes on its horizontal edges.
// Within a mixed interval the positive height is a ratio of linear functions. Integrate
// that ratio exactly, using its series near parallel edges to avoid cancellation.
double patchArea(double a, double b, double c, double d) {
    if (a >= 0 && b >= 0 && c >= 0 && d >= 0)
        return 1;
    if (a <= 0 && b <= 0 && c <= 0 && d <= 0)
        return 0;
    const auto crossing = [](double x, double y) { return (x < 0) != (y < 0) ? x / (x - y) : 1.0; };
    const double u = crossing(a, b), v = crossing(c, d);
    double left = 0, area = 0;
    for (const double right : {std::min(u, v), std::max(u, v), 1.0}) {
        if (right <= left)
            continue;
        const double mid = (left + right) * 0.5;
        const double top = a + (b - a) * mid, bottom = c + (d - c) * mid;
        if (top >= 0 && bottom >= 0)
            area += right - left;
        else if (top > 0 || bottom > 0) {
            const auto ends = [&](double x) {
                const double t = std::abs(a + (b - a) * x), s = std::abs(c + (d - c) * x);
                return std::pair{t + s, top > 0 ? t : s};
            };
            auto lo = ends(left), hi = ends(right);
            if (lo.first > hi.first)
                std::swap(lo, hi);
            const double r = lo.first / hi.first, gap = 1 - r;
            const double weight = r == 0       ? 1
                                  : gap < 1e-4 ? 0.5 + gap / 6 + gap * gap / 12
                                               : (gap + r * std::log(r)) / (gap * gap);
            const double h0 = lo.first == 0 ? 0 : lo.second / lo.first;
            area += (right - left) * (h0 * (1 - weight) + hi.second / hi.first * weight);
        }
        left = right;
    }
    return area;
}

// Clamp/mirror extend each edge by half a texel. Combining the two halves gives one
// cell per texel in either axis, including 1D textures. Repeat closes the seam instead.
double maskCoverage(const uint8_t* src, uint32_t w, uint32_t h, CutoutFilter filter, int bias) {
    std::array<double, 256> table{};
    for (int i = 0; i < 256; ++i) {
        const int value = i == 0 || i == 255 ? i : std::clamp(i + bias, 0, 255);
        table[i] = double(static_cast<float>(value) / 255.0f) - filter.alphaTest;
    }
    // Binary masks and their first reductions repeat a small number of patches. Reuse
    // exact areas within this level and bias. A collision just recomputes the integral.
    struct Entry {
        uint32_t key;
        double area;
    };
    Entry cache[1024]{};  // key 0 (all transparent) always has zero area
    double area = 0;
    for (uint32_t y = 0; y < h; ++y) {
        const uint32_t y1 = y + 1 < h ? y + 1 : 0;
        const auto* top = src + size_t(y) * w * 4 + 3;
        const auto* bottom = src + size_t(y1) * w * 4 + 3;
        for (uint32_t x = 0; x < w; ++x) {
            const uint32_t a0 = top[4 * x];
            const double a = table[a0];
            if (!filter.linear) {
                area += a >= 0 ? 1.0 : 0.0;
                continue;
            }
            const uint32_t x1 = x + 1 < w ? x + 1 : 0;
            const uint32_t b0 = top[4 * x1], c0 = bottom[4 * x], d0 = bottom[4 * x1];
            if (a0 == b0 && a0 == c0 && a0 == d0) {
                area += a >= 0 ? 1.0 : 0.0;
                continue;
            }
            const double b = table[b0], c = table[c0], d = table[d0];
            const bool edgeX = x1 == 0 && !filter.repeatU, edgeY = y1 == 0 && !filter.repeatV;
            if (edgeX && edgeY)
                area += 0.25 * ((a >= 0) + (b >= 0) + (c >= 0) + (d >= 0));
            else if (edgeX)
                area += 0.5 * (patchArea(a, a, c, c) + patchArea(b, b, d, d));
            else if (edgeY)
                area += 0.5 * (patchArea(a, b, a, b) + patchArea(c, d, c, d));
            else {
                const uint32_t key = a0 | (b0 << 8) | (c0 << 16) | (d0 << 24);
                auto& e = cache[(key * 2654435769u) >> 22];
                if (key != e.key)
                    e = {key, patchArea(a, b, c, d)};
                area += e.area;
            }
        }
    }
    return area / (double(w) * h);
}

}  // namespace

std::vector<uint8_t> buildCutoutMipChainRgba8(const uint8_t* rgba, uint32_t width, uint32_t height, bool srgb,
                                              CutoutFilter filter, uint32_t* levelCount) {
    // Finish all reductions before fitting so a correction cannot feed back into coarser levels.
    auto chain = buildChain(rgba, width, height, srgb, false, levelCount);
    const double target = maskCoverage(rgba, width, height, filter, 0);
    auto* pixels = chain.data();
    while (width > 1 || height > 1) {
        pixels += size_t(width) * height * 4;
        width = std::max(1u, width >> 1);
        height = std::max(1u, height >> 1);
        int best = 0;
        double error = maskCoverage(pixels, width, height, filter, 0) - target;
        if (std::abs(error) < 1e-9)
            continue;
        const int direction = error < 0 ? 1 : -1;
        int low = 1, high = 254;
        while (low <= high) {
            const int mid = (low + high) / 2;
            const double delta = maskCoverage(pixels, width, height, filter, mid * direction) - target;
            if (std::abs(delta) < std::abs(error) || (std::abs(delta) == std::abs(error) && mid < best)) {
                best = mid;
                error = delta;
            }
            if (delta * direction < 0)
                low = mid + 1;
            else
                high = mid - 1;
        }
        if (best == 0)
            continue;
        for (size_t i = 3; i < size_t(width) * height * 4; i += 4) {
            if (pixels[i] != 0 && pixels[i] != 255)
                pixels[i] = static_cast<uint8_t>(std::clamp(pixels[i] + best * direction, 0, 255));
        }
    }
    return chain;
}

std::vector<uint8_t> buildMipChainRgba8(const uint8_t* rgba, uint32_t width, uint32_t height, bool srgb, uint32_t* levelCount) {
    return buildChain(rgba, width, height, srgb, false, levelCount);
}

std::vector<uint8_t> buildBc5Footprint(const uint8_t* blocks, uint32_t width, uint32_t height) {
    auto tensor = buildChain(blocks, width, height, false, false, nullptr, true, true, true);
    const size_t base = size_t(width) * height * 4;
    const size_t count = (tensor.size() - base) / 6;
    const auto* directions = tensor.data() + base + count * 4;
    // Compact over the discarded base level. All unread mip data lies ahead of the write cursor.
    for (size_t i = 0; i < count; ++i) {
        tensor[i * 4] = directions[i * 2];
        tensor[i * 4 + 1] = directions[i * 2 + 1];
        tensor[i * 4 + 2] = tensor[base + i * 4 + 3];
        tensor[i * 4 + 3] = 0;
    }
    tensor.resize(count * 4);
    return tensor;
}

std::vector<uint8_t> buildNormalFootprint(const uint8_t* rgba, uint32_t width, uint32_t height, bool normalize,
                                          bool directional) {
    return buildChain(rgba, width, height, false, normalize, nullptr, true, directional);
}

std::vector<uint8_t> buildMipChainNormalRgba8(const uint8_t* rgba, uint32_t width, uint32_t height, uint32_t* levelCount) {
    return buildChain(rgba, width, height, false, true, levelCount);
}

}  // namespace nova::asset
