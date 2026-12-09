// Procedural tileable PBR materials for the virtual texture benches and examples (no art assets needed): a height field from periodic
// noise per kind, turned into base colour, tangent-space normal and ORM. Deterministic and independent of the thread count.

#include <algorithm>
#include <atomic>
#include <cmath>
#include <thread>

#include "nova/asset/vtex.h"

namespace nova::asset {
namespace {

inline uint32_t hash3(uint32_t a, uint32_t b, uint32_t c) {
    uint32_t h = a * 0x9e3779b1u ^ (b + 0x7f4a7c15u) * 0x85ebca6bu ^ (c + 0x165667b1u) * 0xc2b2ae35u;
    h ^= h >> 15;
    h *= 0x2c1b3c6du;
    h ^= h >> 12;
    h *= 0x297a2d39u;
    h ^= h >> 15;
    return h;
}
inline float rnd(uint32_t a, uint32_t b, uint32_t c) { return static_cast<float>(hash3(a, b, c) >> 8) * (1.0f / 16777216.0f); }
inline float fade(float t) { return t * t * t * (t * (t * 6.0f - 15.0f) + 10.0f); }
inline float mixf(float a, float b, float t) { return a + (b - a) * t; }
inline float sat(float v) { return std::min(1.0f, std::max(0.0f, v)); }
inline float smooth(float a, float b, float x) {
    const float t = sat((x - a) / (b - a));
    return t * t * (3.0f - 2.0f * t);
}

/// Periodic value noise: (x, y) in cells, `px` x `py` cells per period (wraps), salted by `salt`.
float vnoise(float x, float y, int px, int py, uint32_t salt) {
    const float fx = std::floor(x), fy = std::floor(y);
    const int ix = static_cast<int>(fx), iy = static_cast<int>(fy);
    const float u = fade(x - fx), v = fade(y - fy);
    auto at = [&](int i, int j) { return rnd(static_cast<uint32_t>(((i % px) + px) % px), static_cast<uint32_t>(((j % py) + py) % py), salt); };
    return mixf(mixf(at(ix, iy), at(ix + 1, iy), u), mixf(at(ix, iy + 1), at(ix + 1, iy + 1), u), v);
}

/// Periodic fractal noise over the unit square: `cells` lattice cells across at the first octave (x stretched by `sx`, y by `sy`).
float fbm(float u, float v, int cellsX, int cellsY, int octaves, float gain, uint32_t salt) {
    float sum = 0, amp = 1, norm = 0;
    for (int o = 0; o < octaves; ++o) {
        const int cx = cellsX << o, cy = cellsY << o;
        if (cx > 16384 || cy > 16384) break;
        sum += amp * vnoise(u * static_cast<float>(cx), v * static_cast<float>(cy), cx, cy, salt + static_cast<uint32_t>(o) * 131u);
        norm += amp;
        amp *= gain;
    }
    return sum / norm;
}

struct Color3 {
    float r, g, b;
};
Color3 mix3(Color3 a, Color3 b, float t) { return {mixf(a.r, b.r, t), mixf(a.g, b.g, t), mixf(a.b, b.b, t)}; }
Color3 palette(float h, float s, float v) {
    h = h - std::floor(h);
    const float k = h * 6.0f;
    const float c = v * s, x = c * (1 - std::fabs(std::fmod(k, 2.0f) - 1)), m = v - c;
    Color3 r;
    switch (static_cast<int>(k) % 6) {
    case 0: r = {c, x, 0}; break;
    case 1: r = {x, c, 0}; break;
    case 2: r = {0, c, x}; break;
    case 3: r = {0, x, c}; break;
    case 4: r = {x, 0, c}; break;
    default: r = {c, 0, x}; break;
    }
    return {r.r + m, r.g + m, r.b + m};
}

struct Texel {
    float h;           // height 0..1
    Color3 color;      // linear albedo
    float ao, rough, metal;
};

Texel shade(const std::string& kind, float u, float v, uint32_t seed, float tintHue) {
    Texel t;
    const uint32_t s = seed * 7919u;
    const float coarse = fbm(u, v, 3, 3, 4, 0.5f, s + 1);
    const float detail = fbm(u, v, 16, 16, 9, 0.62f, s + 2);
    const float grain = fbm(u, v, 256, 256, 4, 0.7f, s + 3);
    t.metal = 0;
    t.ao = 1;
    if (kind == "brick") {
        const float rows = 8, cols = 4;
        const float ry = v * rows;
        const int row = static_cast<int>(std::floor(ry));
        float rx = u * cols + (row % 2 ? 0.5f : 0.0f);
        const float fx = rx - std::floor(rx), fy = ry - std::floor(ry);
        const float edge = std::min(std::min(fx, 1 - fx) * (1.0f / cols) * 1.0f, std::min(fy, 1 - fy) * (1.0f / rows) * 0.5f) * 40.0f;
        const float brickMask = smooth(0.1f, 0.35f, std::min(std::min(fx, 1.0f - fx) * 1.6f, std::min(fy, 1.0f - fy) * 3.0f));
        (void)edge;
        const float tint = rnd(static_cast<uint32_t>(std::floor(rx)) % static_cast<uint32_t>(cols), static_cast<uint32_t>(row), s);
        const Color3 brick = mix3(palette(0.03f + tintHue * 0.05f, 0.65f, 0.55f), palette(0.06f + tintHue * 0.05f, 0.5f, 0.35f), tint);
        const Color3 mortar = {0.5f, 0.48f, 0.44f};
        t.h = brickMask * (0.55f + 0.45f * detail) + (1 - brickMask) * 0.1f * grain;
        t.color = mix3(mortar, {brick.r * (0.7f + 0.6f * detail), brick.g * (0.7f + 0.6f * detail), brick.b * (0.7f + 0.6f * detail)}, brickMask);
        t.rough = mixf(0.95f, 0.7f + 0.25f * grain, brickMask);
        t.ao = 0.55f + 0.45f * brickMask;
    } else if (kind == "wood") {
        const float planks = 6;
        const float pu = u * planks;
        const int plank = static_cast<int>(std::floor(pu));
        const float fu = pu - std::floor(pu);
        const float warp = fbm(u, v, 6, 2, 4, 0.5f, s + 5);
        const float ring = std::sin((fbm(u, v, 12, 3, 5, 0.5f, s + 6) * 14.0f + warp * 9.0f) * 3.14159265f) * 0.5f + 0.5f;
        const float streak = fbm(u, v, 24, 512, 5, 0.6f, s + 7);
        const float pt = rnd(static_cast<uint32_t>(plank) % 6u, 0, s);
        const Color3 light = palette(0.07f + tintHue * 0.04f, 0.55f, 0.72f), dark = palette(0.06f + tintHue * 0.04f, 0.75f, 0.3f);
        const float seam = smooth(0.0f, 0.03f, std::min(fu, 1.0f - fu));
        t.color = mix3(light, dark, sat(ring * 0.55f + streak * 0.5f - 0.15f + (pt - 0.5f) * 0.4f));
        t.color = {t.color.r * (0.55f + 0.45f * seam), t.color.g * (0.55f + 0.45f * seam), t.color.b * (0.55f + 0.45f * seam)};
        t.h = seam * (0.6f + 0.3f * streak) + 0.1f * ring;
        t.rough = 0.45f + 0.4f * streak;
        t.ao = 0.5f + 0.5f * seam;
    } else if (kind == "metal") {
        const float brushed = fbm(u, v, 4, 1024, 6, 0.65f, s + 8);
        const float scratch = std::pow(fbm(u, v, 64, 2048, 3, 0.7f, s + 9), 6.0f) * 6.0f;
        const float rust = smooth(0.55f, 0.75f, coarse * 0.7f + detail * 0.5f);
        const Color3 steel = palette(0.58f + tintHue * 0.05f, 0.08f, 0.55f + 0.2f * brushed);
        const Color3 oxide = palette(0.05f, 0.8f, 0.25f + 0.2f * grain);
        t.color = mix3({steel.r + sat(scratch) * 0.15f, steel.g + sat(scratch) * 0.15f, steel.b + sat(scratch) * 0.15f}, oxide, rust);
        t.h = 0.5f + 0.2f * brushed - 0.2f * sat(scratch) + 0.2f * rust * grain;
        t.metal = 1.0f - rust;
        t.rough = mixf(0.25f + 0.25f * brushed, 0.85f, rust);
    } else if (kind == "moss") {
        const float clump = smooth(0.35f, 0.7f, coarse * 0.6f + detail * 0.6f);
        const Color3 g0 = palette(0.25f + tintHue * 0.06f, 0.7f, 0.18f), g1 = palette(0.2f + tintHue * 0.06f, 0.65f, 0.5f);
        t.color = mix3(g0, g1, clump * (0.5f + 0.5f * grain));
        t.h = clump * (0.5f + 0.5f * detail);
        t.rough = 0.9f;
        t.ao = 0.35f + 0.65f * clump;
    } else if (kind == "sand") {
        const float ripple = std::sin((u * 24.0f + fbm(u, v, 4, 4, 4, 0.5f, s + 10) * 3.0f) * 6.2831853f) * 0.5f + 0.5f;
        t.color = mix3(palette(0.11f + tintHue * 0.03f, 0.35f, 0.82f), palette(0.09f + tintHue * 0.03f, 0.45f, 0.6f), sat(grain * 0.8f + ripple * 0.3f - 0.1f));
        t.h = 0.5f * ripple + 0.3f * detail + 0.2f * grain;
        t.rough = 0.95f;
        t.ao = 0.7f + 0.3f * ripple;
    } else if (kind == "tile") {
        const float n = 6.0f;
        const float fu = u * n - std::floor(u * n), fv = v * n - std::floor(v * n);
        const uint32_t ti = static_cast<uint32_t>(std::floor(u * n)) % 6u, tj = static_cast<uint32_t>(std::floor(v * n)) % 6u;
        const float body = smooth(0.0f, 0.05f, std::min(std::min(fu, 1 - fu), std::min(fv, 1 - fv)));
        const float tintv = rnd(ti, tj, s);
        const Color3 glaze = palette(0.52f + tintHue * 0.1f + tintv * 0.04f, 0.45f, 0.5f + 0.2f * tintv);
        t.color = mix3({0.3f, 0.3f, 0.3f}, {glaze.r * (0.85f + 0.3f * grain), glaze.g * (0.85f + 0.3f * grain), glaze.b * (0.85f + 0.3f * grain)}, body);
        t.h = body * (0.7f + 0.2f * detail);
        t.rough = mixf(0.9f, 0.15f + 0.3f * detail, body);
        t.ao = 0.6f + 0.4f * body;
    } else if (kind == "lava") {
        const float crack = std::pow(1.0f - std::fabs(fbm(u, v, 5, 5, 6, 0.55f, s + 11) * 2.0f - 1.0f), 5.0f);
        const Color3 rock = palette(0.03f, 0.2f, 0.06f + 0.12f * detail);
        const Color3 glow = palette(0.07f - 0.04f * crack, 0.9f, 0.4f + 0.8f * crack);
        t.color = mix3(rock, glow, sat(crack * 1.3f - 0.1f));
        t.h = (1.0f - crack) * (0.5f + 0.5f * detail);
        t.rough = 0.85f - 0.4f * crack;
        t.ao = 0.4f + 0.6f * (1 - crack);
    } else if (kind == "snow") {
        t.color = mix3({0.82f, 0.86f, 0.92f}, {0.97f, 0.98f, 1.0f}, sat(detail * 1.2f - 0.1f));
        t.h = 0.6f * coarse + 0.4f * detail;
        t.rough = 0.7f - 0.3f * grain;
        t.ao = 0.75f + 0.25f * detail;
    } else {   // "stone"
        const float crack = std::pow(1.0f - std::fabs(fbm(u, v, 6, 6, 5, 0.55f, s + 12) * 2.0f - 1.0f), 9.0f);
        const Color3 a = palette(0.08f + tintHue * 0.08f, 0.12f, 0.38f), b = palette(0.1f + tintHue * 0.08f, 0.18f, 0.62f);
        const float m = sat(coarse * 0.8f + detail * 0.7f - 0.2f);
        t.color = mix3(a, b, m);
        t.color = {t.color.r * (1 - 0.55f * crack) * (0.85f + 0.3f * grain), t.color.g * (1 - 0.55f * crack) * (0.85f + 0.3f * grain), t.color.b * (1 - 0.55f * crack) * (0.85f + 0.3f * grain)};
        t.h = 0.65f * detail + 0.35f * coarse - 0.4f * crack;
        t.rough = 0.55f + 0.4f * grain;
        t.ao = 1.0f - 0.7f * crack;
    }
    return t;
}

inline float toSrgb(float c) {
    c = sat(c);
    return c <= 0.0031308f ? c * 12.92f : 1.055f * std::pow(c, 1.0f / 2.4f) - 0.055f;
}

}  // namespace

Result<ProceduralMaterial> generateProceduralMaterial(const std::string& kind, uint32_t seed, uint32_t width, uint32_t height) {
    static const char* const kinds[] = {"stone", "brick", "wood", "metal", "moss", "sand", "tile", "lava", "snow"};
    if (std::find_if(std::begin(kinds), std::end(kinds), [&](const char* k) { return kind == k; }) == std::end(kinds))
        return makeError(err::ASSET_1, "unknown procedural material kind '" + kind + "' (stone, brick, wood, metal, moss, sand, tile, lava or snow)");
    if (width == 0 || height == 0 || width > 32768 || height > 32768) return makeError(err::ASSET_1, "procedural material: the size must be 1..32768 texels per side");
    ProceduralMaterial m;
    const size_t n = static_cast<size_t>(width) * height;
    m.color.resize(n * 4);
    m.normal.resize(n * 4);
    m.orm.resize(n * 4);
    std::vector<float> heights(n);
    const float tintHue = rnd(seed, 17, 3) - 0.5f;
    const unsigned threads = std::max(1u, std::thread::hardware_concurrency());
    auto parallel = [&](const std::function<void(uint32_t)>& rowFn) {
        std::atomic<uint32_t> next{0};
        std::vector<std::thread> pool;
        for (unsigned t = 0; t < threads; ++t) {
            pool.emplace_back([&] {
                for (;;) {
                    const uint32_t y = next.fetch_add(1);
                    if (y >= height) return;
                    rowFn(y);
                }
            });
        }
        for (auto& t : pool) t.join();
    };
    parallel([&](uint32_t y) {
        for (uint32_t x = 0; x < width; ++x) {
            const float u = (static_cast<float>(x) + 0.5f) / static_cast<float>(width), v = (static_cast<float>(y) + 0.5f) / static_cast<float>(height);
            const Texel t = shade(kind, u, v, seed, tintHue);
            const size_t i = static_cast<size_t>(y) * width + x;
            heights[i] = t.h;
            uint8_t* c = &m.color[i * 4];
            c[0] = static_cast<uint8_t>(toSrgb(t.color.r) * 255.0f + 0.5f);
            c[1] = static_cast<uint8_t>(toSrgb(t.color.g) * 255.0f + 0.5f);
            c[2] = static_cast<uint8_t>(toSrgb(t.color.b) * 255.0f + 0.5f);
            c[3] = 255;
            uint8_t* o = &m.orm[i * 4];
            o[0] = static_cast<uint8_t>(sat(t.ao) * 255.0f + 0.5f);
            o[1] = static_cast<uint8_t>(sat(t.rough) * 255.0f + 0.5f);
            o[2] = static_cast<uint8_t>(sat(t.metal) * 255.0f + 0.5f);
            o[3] = 255;
        }
    });
    // Normals from the (wrapping) height field; the strength is relative to the texel size so every resolution looks alike.
    const float strength = 6.0f * static_cast<float>(std::max(width, height)) / 1024.0f;
    parallel([&](uint32_t y) {
        for (uint32_t x = 0; x < width; ++x) {
            const uint32_t xl = (x + width - 1) % width, xr = (x + 1) % width, yu = (y + height - 1) % height, yd = (y + 1) % height;
            const float dx = (heights[static_cast<size_t>(y) * width + xr] - heights[static_cast<size_t>(y) * width + xl]) * strength * 0.5f;
            const float dy = (heights[static_cast<size_t>(yd) * width + x] - heights[static_cast<size_t>(yu) * width + x]) * strength * 0.5f;
            const float len = std::sqrt(dx * dx + dy * dy + 1.0f);
            uint8_t* o = &m.normal[(static_cast<size_t>(y) * width + x) * 4];
            o[0] = static_cast<uint8_t>(sat((-dx / len) * 0.5f + 0.5f) * 255.0f + 0.5f);
            o[1] = static_cast<uint8_t>(sat((-dy / len) * 0.5f + 0.5f) * 255.0f + 0.5f);
            o[2] = static_cast<uint8_t>(sat((1.0f / len) * 0.5f + 0.5f) * 255.0f + 0.5f);
            o[3] = 255;
        }
    });
    return m;
}

}  // namespace nova::asset
