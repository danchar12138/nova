// Procedural high resolution meshes for the geometry benchmark (B3) and tests.

#include <algorithm>
#include <cmath>

#include "nova/asset/vgeo.h"

namespace nova::asset {
namespace {

constexpr float kPi = 3.14159265358979f;

uint32_t hash3(int32_t x, int32_t y, int32_t z, uint32_t seed) {
    uint32_t h = seed * 374761393u + static_cast<uint32_t>(x) * 668265263u + static_cast<uint32_t>(y) * 2246822519u + static_cast<uint32_t>(z) * 3266489917u;
    h = (h ^ (h >> 13)) * 1274126177u;
    return h ^ (h >> 16);
}

float valueNoise(float x, float y, float z, uint32_t seed) {
    const int32_t ix = static_cast<int32_t>(std::floor(x)), iy = static_cast<int32_t>(std::floor(y)), iz = static_cast<int32_t>(std::floor(z));
    const float fx = x - static_cast<float>(ix), fy = y - static_cast<float>(iy), fz = z - static_cast<float>(iz);
    auto s = [](float t) { return t * t * (3.0f - 2.0f * t); };
    const float sx = s(fx), sy = s(fy), sz = s(fz);
    auto v = [&](int dx, int dy, int dz) { return static_cast<float>(hash3(ix + dx, iy + dy, iz + dz, seed) & 0xffffff) / 16777215.0f; };
    const float a = v(0, 0, 0) + (v(1, 0, 0) - v(0, 0, 0)) * sx;
    const float b = v(0, 1, 0) + (v(1, 1, 0) - v(0, 1, 0)) * sx;
    const float c = v(0, 0, 1) + (v(1, 0, 1) - v(0, 0, 1)) * sx;
    const float d = v(0, 1, 1) + (v(1, 1, 1) - v(0, 1, 1)) * sx;
    const float e = a + (b - a) * sy, f = c + (d - c) * sy;
    return e + (f - e) * sz;
}

float fbm(float x, float y, float z, uint32_t seed, int octaves) {
    float sum = 0, amp = 0.5f, freq = 1.0f, norm = 0;
    for (int i = 0; i < octaves; ++i) {
        sum += (valueNoise(x * freq, y * freq, z * freq, seed + static_cast<uint32_t>(i) * 101u) - 0.5f) * amp;
        norm += amp;
        amp *= 0.5f;
        freq *= 2.03f;
    }
    return sum / norm;
}

void push(VgSource& s, float x, float y, float z, float u, float v) {
    s.positions.push_back(x);
    s.positions.push_back(y);
    s.positions.push_back(z);
    s.uvs.push_back(u);
    s.uvs.push_back(v);
}

VgSource rock(uint32_t seed, uint32_t triangles) {
    // Latitude/longitude sphere with welded poles: 2 * w * (h - 1) triangles, w = 2h.
    const uint32_t h = std::max(3u, static_cast<uint32_t>((1.0 + std::sqrt(1.0 + triangles)) / 2.0));
    const uint32_t w = 2 * h;
    VgSource s;
    const float ox = static_cast<float>(seed & 255) * 0.37f, oy = static_cast<float>((seed >> 8) & 255) * 0.29f;
    auto at = [&](float dx, float dy, float dz, float u, float v) {
        const float n = fbm(dx * 1.7f + ox, dy * 1.7f + oy, dz * 1.7f + 3.0f, seed, 6);
        const float ridge = 1.0f - std::fabs(fbm(dx * 3.1f + 5.0f, dy * 3.1f, dz * 3.1f + oy, seed + 7, 4) * 2.0f);
        const float r = 1.0f + n * 0.7f + ridge * 0.08f;
        push(s, dx * r, dy * r, dz * r, u, v);
    };
    at(0, 1, 0, 0.5f, 0);
    for (uint32_t i = 1; i < h; ++i) {
        const float phi = kPi * static_cast<float>(i) / static_cast<float>(h);
        for (uint32_t j = 0; j < w; ++j) {
            const float th = 2.0f * kPi * static_cast<float>(j) / static_cast<float>(w);
            at(std::sin(phi) * std::cos(th), std::cos(phi), std::sin(phi) * std::sin(th), static_cast<float>(j) / static_cast<float>(w), static_cast<float>(i) / static_cast<float>(h));
        }
    }
    at(0, -1, 0, 0.5f, 1);
    const uint32_t south = 1 + (h - 1) * w;
    auto ring = [&](uint32_t i, uint32_t j) { return 1 + (i - 1) * w + (j % w); };
    for (uint32_t j = 0; j < w; ++j) {
        s.indices.insert(s.indices.end(), {0, ring(1, j + 1), ring(1, j)});
    }
    for (uint32_t i = 1; i + 1 < h; ++i)
        for (uint32_t j = 0; j < w; ++j) {
            const uint32_t a = ring(i, j), b = ring(i, j + 1), c = ring(i + 1, j), d = ring(i + 1, j + 1);
            s.indices.insert(s.indices.end(), {a, b, c, b, d, c});
        }
    for (uint32_t j = 0; j < w; ++j) {
        s.indices.insert(s.indices.end(), {south, ring(h - 1, j), ring(h - 1, j + 1)});
    }
    return s;
}

VgSource knot(uint32_t seed, uint32_t triangles) {
    const uint32_t sides = 32;
    const uint32_t segments = std::max(8u, triangles / (2 * sides));
    VgSource s;
    const float p = 2.0f + static_cast<float>(seed % 3), q = 3.0f + static_cast<float>((seed / 3) % 3);
    auto centre = [&](float t, float out[3]) {
        const float r = 0.6f + 0.25f * std::cos(q * t);
        out[0] = r * std::cos(p * t);
        out[1] = r * std::sin(p * t);
        out[2] = 0.3f * std::sin(q * t);
    };
    for (uint32_t i = 0; i < segments; ++i) {
        const float t = 2.0f * kPi * static_cast<float>(i) / static_cast<float>(segments);
        const float dt = 1e-3f;
        float c0[3], c1[3], c2[3];
        centre(t - dt, c0);
        centre(t, c1);
        centre(t + dt, c2);
        float tg[3], acc[3];
        for (int k = 0; k < 3; ++k) {
            tg[k] = c2[k] - c0[k];
            acc[k] = c2[k] - 2 * c1[k] + c0[k];
        }
        auto norm = [](float v[3]) {
            const float l = std::sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
            for (int k = 0; k < 3; ++k) v[k] /= (l > 0 ? l : 1);
        };
        norm(tg);
        const float d = acc[0] * tg[0] + acc[1] * tg[1] + acc[2] * tg[2];
        float n[3] = {acc[0] - tg[0] * d, acc[1] - tg[1] * d, acc[2] - tg[2] * d};
        norm(n);
        float b[3] = {tg[1] * n[2] - tg[2] * n[1], tg[2] * n[0] - tg[0] * n[2], tg[0] * n[1] - tg[1] * n[0]};
        for (uint32_t j = 0; j < sides; ++j) {
            const float a = 2.0f * kPi * static_cast<float>(j) / static_cast<float>(sides);
            const float cx = std::cos(a), cy = std::sin(a);
            const float bump = fbm(c1[0] * 6.0f + cx, c1[1] * 6.0f + cy, c1[2] * 6.0f + static_cast<float>(seed), seed, 5);
            const float rad = 0.11f * (1.0f + bump * 0.9f);
            push(s, c1[0] + (n[0] * cx + b[0] * cy) * rad, c1[1] + (n[1] * cx + b[1] * cy) * rad, c1[2] + (n[2] * cx + b[2] * cy) * rad,
                 static_cast<float>(i) / static_cast<float>(segments), static_cast<float>(j) / static_cast<float>(sides));
        }
    }
    for (uint32_t i = 0; i < segments; ++i)
        for (uint32_t j = 0; j < sides; ++j) {
            const uint32_t i1 = (i + 1) % segments, j1 = (j + 1) % sides;
            const uint32_t a = i * sides + j, b = i * sides + j1, c = i1 * sides + j, d = i1 * sides + j1;
            s.indices.insert(s.indices.end(), {a, c, b, b, c, d});
        }
    return s;
}

VgSource terrain(uint32_t seed, uint32_t triangles) {
    const uint32_t n = std::max(3u, static_cast<uint32_t>(std::sqrt(triangles / 2.0)) + 1);
    VgSource s;
    for (uint32_t z = 0; z < n; ++z)
        for (uint32_t x = 0; x < n; ++x) {
            const float fx = static_cast<float>(x) / static_cast<float>(n - 1), fz = static_cast<float>(z) / static_cast<float>(n - 1);
            // The height fades to zero at the border of the patch so that copies of different patches meet without cracks.
            const float edge = std::min(std::min(fx, 1.0f - fx), std::min(fz, 1.0f - fz));
            const float t = std::clamp(edge / 0.06f, 0.0f, 1.0f);
            const float h = (fbm(fx * 3.0f, 0.0f, fz * 3.0f, seed, 8) * 0.9f + (1.0f - std::fabs(fbm(fx * 5.0f + 9.0f, 1.0f, fz * 5.0f, seed + 3, 5) * 2.0f)) * 0.12f) * (t * t * (3.0f - 2.0f * t));
            push(s, fx * 2.0f - 1.0f, h, fz * 2.0f - 1.0f, fx, fz);
        }
    for (uint32_t z = 0; z + 1 < n; ++z)
        for (uint32_t x = 0; x + 1 < n; ++x) {
            const uint32_t a = z * n + x, b = a + 1, c = a + n, d = c + 1;
            s.indices.insert(s.indices.end(), {a, c, b, b, c, d});
        }
    return s;
}

}  // namespace

Result<VgSource> makeProceduralMesh(const std::string& kind, uint32_t seed, uint32_t triangles) {
    if (triangles < 8) return makeError(err::ASSET_1, "procedural mesh needs at least 8 triangles");
    if (kind == "rock") return rock(seed, triangles);
    if (kind == "knot") return knot(seed, triangles);
    if (kind == "terrain") return terrain(seed, triangles);
    return makeError(err::ASSET_1, "unknown procedural mesh kind '" + kind + "' (rock, knot, terrain)");
}

}  // namespace nova::asset
