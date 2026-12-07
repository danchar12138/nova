// BC7 / BC5 / BC4 encoders. See include/nova/asset/bcn.h and docs/architecture/asset.md for the design and measured quality.
//
// BC7 uses three of the eight modes: 6 (one RGBA line, 4-bit indices; the workhorse), 5 (RGB line + separate alpha line with a channel
// rotation: uncorrelated data such as occlusion/roughness/metalness packs) and 1 (two RGB subsets out of the 64 partitions: edges between
// two colours; opaque blocks only). Mode 6 always runs; the others only when its error is above a gate, so smooth content stays cheap.

#include "nova/asset/bcn.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <thread>

namespace nova::asset {
namespace {

// ---- BC7 tables ----------------------------------------------------------------------------------------------------------------

constexpr uint8_t kW2[4] = {0, 21, 43, 64};
constexpr uint8_t kW3[8] = {0, 9, 18, 27, 37, 46, 55, 64};
constexpr uint8_t kW4[16] = {0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64};

// The 64 two-subset partitions: bit i set = texel i belongs to subset 1 (texel 0 is always in subset 0). `kAnchor2` is the texel
// of subset 1 whose index loses its top bit. Both tables were read back from a conforming decoder (see docs/architecture/asset.md).
constexpr uint16_t kPartition2[64] = {
    0xcccc, 0x8888, 0xeeee, 0xecc8, 0xc880, 0xfeec, 0xfec8, 0xec80, 0xc800, 0xffec, 0xfe80, 0xe800, 0xffe8, 0xff00, 0xfff0, 0xf000,
    0xf710, 0x008e, 0x7100, 0x08ce, 0x008c, 0x7310, 0x3100, 0x8cce, 0x088c, 0x3110, 0x6666, 0x366c, 0x17e8, 0x0ff0, 0x718e, 0x399c,
    0xaaaa, 0xf0f0, 0x5a5a, 0x33cc, 0x3c3c, 0x55aa, 0x9696, 0xa55a, 0x73ce, 0x13c8, 0x324c, 0x3bdc, 0x6996, 0xc33c, 0x9966, 0x0660,
    0x0272, 0x04e4, 0x4e40, 0x2720, 0xc936, 0x936c, 0x39c6, 0x639c, 0x9336, 0x9cc6, 0x817e, 0xe718, 0xccf0, 0x0fcc, 0x7744, 0xee22};
constexpr uint8_t kAnchor2[64] = {15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 2, 8, 2, 2, 8,
                                  8,  15, 2,  8,  2,  2,  8,  8,  2,  2,  15, 15, 6,  8,  2,  8,  15, 15, 2, 8, 2, 2,
                                  2,  15, 15, 6,  6,  2,  6,  8,  15, 15, 2,  2,  15, 15, 15, 15, 15, 2,  2, 15};

inline int lerp64(int a, int b, int w) { return (a * (64 - w) + b * w + 32) >> 6; }
inline int clampi(int v, int lo, int hi) { return v < lo ? lo : (v > hi ? hi : v); }
inline float clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }

struct BitWriter {
    uint8_t bytes[16] = {};
    int pos = 0;
    void put(uint32_t value, int bits) {
        for (int i = 0; i < bits; ++i, ++pos) bytes[pos >> 3] = static_cast<uint8_t>(bytes[pos >> 3] | (((value >> i) & 1u) << (pos & 7)));
    }
};

struct BitReader {
    const uint8_t* bytes;
    int pos = 0;
    uint32_t get(int bits) {
        uint32_t v = 0;
        for (int i = 0; i < bits; ++i, ++pos) v |= static_cast<uint32_t>((bytes[pos >> 3] >> (pos & 7)) & 1) << i;
        return v;
    }
};

/// Up to 16 texels with `nch` channels each (channel indices are 0..nch-1; callers remap).
struct Pixels {
    int n = 0;
    int v[16][4] = {};
};

// ---- line fitting ----------------------------------------------------------------------------------------------------------------

/// Least-squares endpoints for fixed indices: minimises sum |e0 (1 - a) + e1 a - p|^2 with a = weight/64. False when the system is degenerate.
bool refineEndpoints(const Pixels& s, int nch, const uint8_t* wt, const uint8_t* idx, float* e0, float* e1) {
    float alpha = 0, beta = 0, gamma = 0;
    float sp0[4] = {}, sp1[4] = {};
    for (int i = 0; i < s.n; ++i) {
        const float a = static_cast<float>(wt[idx[i]]) / 64.0f;
        const float b = 1.0f - a;
        alpha += b * b;
        beta += a * b;
        gamma += a * a;
        for (int c = 0; c < nch; ++c) {
            sp0[c] += b * static_cast<float>(s.v[i][c]);
            sp1[c] += a * static_cast<float>(s.v[i][c]);
        }
    }
    const float det = alpha * gamma - beta * beta;
    if (det < 1e-4f) return false;
    for (int c = 0; c < nch; ++c) {
        e0[c] = clampf((gamma * sp0[c] - beta * sp1[c]) / det, 0.0f, 255.0f);
        e1[c] = clampf((alpha * sp1[c] - beta * sp0[c]) / det, 0.0f, 255.0f);
    }
    return true;
}

/// Index of every texel against continuous endpoints (used by the fit; the final assignment uses the quantised palette).
void floatIndices(const Pixels& s, int nch, const float* e0, const float* e1, int levels, uint8_t* idx) {
    float d[4], dd = 0;
    for (int c = 0; c < nch; ++c) {
        d[c] = e1[c] - e0[c];
        dd += d[c] * d[c];
    }
    for (int i = 0; i < s.n; ++i) {
        if (dd < 1e-6f) {
            idx[i] = 0;
            continue;
        }
        float t = 0;
        for (int c = 0; c < nch; ++c) t += (static_cast<float>(s.v[i][c]) - e0[c]) * d[c];
        t = clampf(t / dd, 0.0f, 1.0f);
        idx[i] = static_cast<uint8_t>(static_cast<int>(t * static_cast<float>(levels - 1) + 0.5f));
    }
}

/// Principal-axis line through the texels (power iteration, fixed start and count: deterministic), then two least-squares passes.
void fitLine(const Pixels& s, int nch, const uint8_t* wt, int levels, float* e0, float* e1) {
    float mean[4] = {};
    for (int i = 0; i < s.n; ++i)
        for (int c = 0; c < nch; ++c) mean[c] += static_cast<float>(s.v[i][c]);
    for (int c = 0; c < nch; ++c) mean[c] /= static_cast<float>(s.n);
    float cov[4][4] = {};
    for (int i = 0; i < s.n; ++i) {
        float d[4];
        for (int c = 0; c < nch; ++c) d[c] = static_cast<float>(s.v[i][c]) - mean[c];
        for (int a = 0; a < nch; ++a)
            for (int b = 0; b < nch; ++b) cov[a][b] += d[a] * d[b];
    }
    int widest = 0;
    for (int c = 1; c < nch; ++c)
        if (cov[c][c] > cov[widest][widest]) widest = c;
    float axis[4] = {};
    for (int c = 0; c < nch; ++c) axis[c] = cov[c][widest];
    float norm = 0;
    for (int it = 0; it < 8; ++it) {
        float next[4] = {};
        for (int a = 0; a < nch; ++a)
            for (int b = 0; b < nch; ++b) next[a] += cov[a][b] * axis[b];
        norm = 0;
        for (int c = 0; c < nch; ++c) norm += next[c] * next[c];
        norm = std::sqrt(norm);
        if (norm < 1e-9f) break;
        for (int c = 0; c < nch; ++c) axis[c] = next[c] / norm;
    }
    float lo = 0, hi = 0;
    if (norm >= 1e-9f) {
        lo = 1e30f;
        hi = -1e30f;
        for (int i = 0; i < s.n; ++i) {
            float t = 0;
            for (int c = 0; c < nch; ++c) t += (static_cast<float>(s.v[i][c]) - mean[c]) * axis[c];
            lo = std::min(lo, t);
            hi = std::max(hi, t);
        }
    } else {
        for (int c = 0; c < nch; ++c) axis[c] = 0;
    }
    for (int c = 0; c < nch; ++c) {
        e0[c] = clampf(mean[c] + axis[c] * lo, 0.0f, 255.0f);
        e1[c] = clampf(mean[c] + axis[c] * hi, 0.0f, 255.0f);
    }
    uint8_t idx[16];
    for (int pass = 0; pass < 2; ++pass) {
        floatIndices(s, nch, e0, e1, levels, idx);
        if (!refineEndpoints(s, nch, wt, idx, e0, e1)) break;
    }
}

/// Best index for every texel against the integer (decoded) endpoints; returns the squared error. Looks at the projected index and its neighbours.
uint32_t assignIndices(const Pixels& s, int nch, const int* e0, const int* e1, const uint8_t* wt, int levels, uint8_t* idx) {
    int pal[16][4];
    for (int l = 0; l < levels; ++l)
        for (int c = 0; c < nch; ++c) pal[l][c] = lerp64(e0[c], e1[c], wt[l]);
    int d[4], dd = 0;
    for (int c = 0; c < nch; ++c) {
        d[c] = e1[c] - e0[c];
        dd += d[c] * d[c];
    }
    uint32_t total = 0;
    for (int i = 0; i < s.n; ++i) {
        int lo = 0, hi = 0;
        if (dd > 0) {
            int dot = 0;
            for (int c = 0; c < nch; ++c) dot += (s.v[i][c] - e0[c]) * d[c];
            const float t = static_cast<float>(dot) / static_cast<float>(dd);
            const int g = clampi(static_cast<int>(t * static_cast<float>(levels - 1) + 0.5f), 0, levels - 1);
            lo = std::max(0, g - 1);
            hi = std::min(levels - 1, g + 1);
        }
        int best = lo;
        uint32_t bestErr = 0xffffffffu;
        for (int l = lo; l <= hi; ++l) {
            uint32_t e = 0;
            for (int c = 0; c < nch; ++c) {
                const int diff = s.v[i][c] - pal[l][c];
                e += static_cast<uint32_t>(diff * diff);
            }
            if (e < bestErr) {
                bestErr = e;
                best = l;
            }
        }
        idx[i] = static_cast<uint8_t>(best);
        total += bestErr;
    }
    return total;
}

// ---- BC7 blocks ------------------------------------------------------------------------------------------------------------------

struct Block {
    Pixels all;       // 4 channels, 16 texels
    bool opaque = true;
};

struct Candidate {
    uint32_t err = 0xffffffffu;
    uint8_t bytes[16] = {};
};

inline int expand7(int q) { return (q << 1) | (q >> 6); }   // 7-bit endpoint (modes 5) to 8 bits

Candidate encodeMode6(const Block& blk) {
    const Pixels& s = blk.all;
    float e0f[4], e1f[4];
    fitLine(s, 4, kW4, 16, e0f, e1f);
    Candidate out;
    int bq0[4] = {}, bq1[4] = {}, bpb0 = 0, bpb1 = 0;
    uint8_t bidx[16] = {};
    for (int round = 0; round < 3; ++round) {
        for (int pb0 = 0; pb0 < 2; ++pb0) {
            for (int pb1 = 0; pb1 < 2; ++pb1) {
                // An opaque block keeps alpha exactly 255: the p-bits are shared with alpha, and only 1 gives (127 << 1 | 1) = 255.
                if (blk.opaque && (pb0 == 0 || pb1 == 0)) continue;
                int q0[4], q1[4], d0[4], d1[4];
                for (int c = 0; c < 4; ++c) {
                    q0[c] = clampi(static_cast<int>(std::floor((e0f[c] - static_cast<float>(pb0)) * 0.5f + 0.5f)), 0, 127);
                    q1[c] = clampi(static_cast<int>(std::floor((e1f[c] - static_cast<float>(pb1)) * 0.5f + 0.5f)), 0, 127);
                    d0[c] = q0[c] * 2 + pb0;
                    d1[c] = q1[c] * 2 + pb1;
                }
                uint8_t idx[16];
                const uint32_t err = assignIndices(s, 4, d0, d1, kW4, 16, idx);
                if (err < out.err) {
                    out.err = err;
                    std::memcpy(bq0, q0, sizeof(q0));
                    std::memcpy(bq1, q1, sizeof(q1));
                    bpb0 = pb0;
                    bpb1 = pb1;
                    std::memcpy(bidx, idx, 16);
                }
            }
        }
        if (out.err == 0 || round == 2 || !refineEndpoints(s, 4, kW4, bidx, e0f, e1f)) break;
    }
    if (bidx[0] >= 8) {   // the anchor texel's index has an implicit zero top bit: swap the endpoints
        for (int c = 0; c < 4; ++c) std::swap(bq0[c], bq1[c]);
        std::swap(bpb0, bpb1);
        for (int i = 0; i < 16; ++i) bidx[i] = static_cast<uint8_t>(15 - bidx[i]);
    }
    BitWriter w;
    w.put(0x40, 7);
    for (int c = 0; c < 4; ++c) {
        w.put(static_cast<uint32_t>(bq0[c]), 7);
        w.put(static_cast<uint32_t>(bq1[c]), 7);
    }
    w.put(static_cast<uint32_t>(bpb0), 1);
    w.put(static_cast<uint32_t>(bpb1), 1);
    for (int i = 0; i < 16; ++i) w.put(bidx[i], i == 0 ? 3 : 4);
    std::memcpy(out.bytes, w.bytes, 16);
    return out;
}

/// Quantises a continuous 8-bit value to the 7-bit endpoint whose expansion is closest.
inline int quant7(float e) {
    int q = clampi(static_cast<int>(e * 127.0f / 255.0f + 0.5f), 0, 127);
    int best = q;
    float bestDiff = 1e30f;
    for (int c = std::max(0, q - 1); c <= std::min(127, q + 1); ++c) {
        const float diff = std::fabs(static_cast<float>(expand7(c)) - e);
        if (diff < bestDiff) {
            bestDiff = diff;
            best = c;
        }
    }
    return best;
}

Candidate encodeMode5(const Block& blk, int rotation) {
    // Rotation r swaps channel r-1 with alpha before encoding (the decoder swaps back).
    Pixels color, alpha;
    color.n = alpha.n = 16;
    for (int i = 0; i < 16; ++i) {
        int p[4] = {blk.all.v[i][0], blk.all.v[i][1], blk.all.v[i][2], blk.all.v[i][3]};
        if (rotation) std::swap(p[rotation - 1], p[3]);
        color.v[i][0] = p[0];
        color.v[i][1] = p[1];
        color.v[i][2] = p[2];
        alpha.v[i][0] = p[3];
    }
    // colour line: 7-bit endpoints, 2-bit indices
    float c0f[4], c1f[4];
    fitLine(color, 3, kW2, 4, c0f, c1f);
    int cq0[3] = {}, cq1[3] = {};
    uint8_t cidx[16] = {};
    uint32_t cerr = 0xffffffffu;
    for (int round = 0; round < 3; ++round) {
        int q0[3], q1[3], d0[4], d1[4];
        for (int c = 0; c < 3; ++c) {
            q0[c] = quant7(c0f[c]);
            q1[c] = quant7(c1f[c]);
            d0[c] = expand7(q0[c]);
            d1[c] = expand7(q1[c]);
        }
        uint8_t idx[16];
        const uint32_t err = assignIndices(color, 3, d0, d1, kW2, 4, idx);
        if (err < cerr) {
            cerr = err;
            std::memcpy(cq0, q0, sizeof(q0));
            std::memcpy(cq1, q1, sizeof(q1));
            std::memcpy(cidx, idx, 16);
        }
        if (cerr == 0 || round == 2 || !refineEndpoints(color, 3, kW2, cidx, c0f, c1f)) break;
    }
    // alpha line: 8-bit endpoints, 2-bit indices
    float a0f[4], a1f[4];
    fitLine(alpha, 1, kW2, 4, a0f, a1f);
    int aq0 = 0, aq1 = 0;
    uint8_t aidx[16] = {};
    uint32_t aerr = 0xffffffffu;
    for (int round = 0; round < 3; ++round) {
        const int q0 = clampi(static_cast<int>(a0f[0] + 0.5f), 0, 255), q1 = clampi(static_cast<int>(a1f[0] + 0.5f), 0, 255);
        uint8_t idx[16];
        const uint32_t err = assignIndices(alpha, 1, &q0, &q1, kW2, 4, idx);
        if (err < aerr) {
            aerr = err;
            aq0 = q0;
            aq1 = q1;
            std::memcpy(aidx, idx, 16);
        }
        if (aerr == 0 || round == 2 || !refineEndpoints(alpha, 1, kW2, aidx, a0f, a1f)) break;
    }
    if (cidx[0] >= 2) {
        for (int c = 0; c < 3; ++c) std::swap(cq0[c], cq1[c]);
        for (int i = 0; i < 16; ++i) cidx[i] = static_cast<uint8_t>(3 - cidx[i]);
    }
    if (aidx[0] >= 2) {
        std::swap(aq0, aq1);
        for (int i = 0; i < 16; ++i) aidx[i] = static_cast<uint8_t>(3 - aidx[i]);
    }
    BitWriter w;
    w.put(0x20, 6);
    w.put(static_cast<uint32_t>(rotation), 2);
    for (int c = 0; c < 3; ++c) {
        w.put(static_cast<uint32_t>(cq0[c]), 7);
        w.put(static_cast<uint32_t>(cq1[c]), 7);
    }
    w.put(static_cast<uint32_t>(aq0), 8);
    w.put(static_cast<uint32_t>(aq1), 8);
    for (int i = 0; i < 16; ++i) w.put(cidx[i], i == 0 ? 1 : 2);
    for (int i = 0; i < 16; ++i) w.put(aidx[i], i == 0 ? 1 : 2);
    Candidate out;
    out.err = cerr + aerr;
    std::memcpy(out.bytes, w.bytes, 16);
    return out;
}

struct SubsetFit {
    uint32_t err = 0xffffffffu;
    int q0[3] = {}, q1[3] = {};
    int pbit = 0;
    uint8_t idx[16] = {};
};

/// One subset of mode 1: RGB endpoints of 6 bits plus a shared p-bit (7 bits), 3-bit indices; `anchor` is the texel (within the subset) with a 2-bit index.
SubsetFit fitSubsetMode1(const Pixels& s, int anchor) {
    float e0f[4], e1f[4];
    fitLine(s, 3, kW3, 8, e0f, e1f);
    SubsetFit best;
    for (int round = 0; round < 3; ++round) {
        for (int pb = 0; pb < 2; ++pb) {
            int q0[3], q1[3], d0[3], d1[3];
            for (int c = 0; c < 3; ++c) {
                // decoded 8-bit value is expand7((q << 1) | pb); invert on the 7-bit scale
                const float t0 = e0f[c] * 127.0f / 255.0f, t1 = e1f[c] * 127.0f / 255.0f;
                q0[c] = clampi(static_cast<int>(std::floor((t0 - static_cast<float>(pb)) * 0.5f + 0.5f)), 0, 63);
                q1[c] = clampi(static_cast<int>(std::floor((t1 - static_cast<float>(pb)) * 0.5f + 0.5f)), 0, 63);
                d0[c] = expand7((q0[c] << 1) | pb);
                d1[c] = expand7((q1[c] << 1) | pb);
            }
            uint8_t idx[16];
            const uint32_t err = assignIndices(s, 3, d0, d1, kW3, 8, idx);
            if (err < best.err) {
                best.err = err;
                std::memcpy(best.q0, q0, sizeof(q0));
                std::memcpy(best.q1, q1, sizeof(q1));
                best.pbit = pb;
                std::memcpy(best.idx, idx, 16);
            }
        }
        if (best.err == 0 || round == 2 || !refineEndpoints(s, 3, kW3, best.idx, e0f, e1f)) break;
    }
    if (best.idx[anchor] >= 4) {
        for (int c = 0; c < 3; ++c) std::swap(best.q0[c], best.q1[c]);
        for (int i = 0; i < s.n; ++i) best.idx[i] = static_cast<uint8_t>(7 - best.idx[i]);
    }
    return best;
}

Candidate encodeMode1(const Block& blk, int partition) {
    const uint16_t mask = kPartition2[partition];
    Pixels sub[2];
    int pos[2][16];
    int anchorPos[2] = {0, 0};
    for (int i = 0; i < 16; ++i) {
        const int k = (mask >> i) & 1;
        if (i == kAnchor2[partition]) anchorPos[1] = sub[1].n;
        for (int c = 0; c < 3; ++c) sub[k].v[sub[k].n][c] = blk.all.v[i][c];
        pos[k][sub[k].n] = i;
        ++sub[k].n;
    }
    Candidate out;
    if (sub[0].n == 0 || sub[1].n == 0) return out;
    const SubsetFit f0 = fitSubsetMode1(sub[0], anchorPos[0]);
    const SubsetFit f1 = fitSubsetMode1(sub[1], anchorPos[1]);
    out.err = f0.err + f1.err;
    uint8_t idx[16];
    for (int k = 0; k < 2; ++k)
        for (int j = 0; j < sub[k].n; ++j) idx[pos[k][j]] = k ? f1.idx[j] : f0.idx[j];
    BitWriter w;
    w.put(0x2, 2);
    w.put(static_cast<uint32_t>(partition), 6);
    for (int c = 0; c < 3; ++c) {
        w.put(static_cast<uint32_t>(f0.q0[c]), 6);
        w.put(static_cast<uint32_t>(f0.q1[c]), 6);
        w.put(static_cast<uint32_t>(f1.q0[c]), 6);
        w.put(static_cast<uint32_t>(f1.q1[c]), 6);
    }
    w.put(static_cast<uint32_t>(f0.pbit), 1);
    w.put(static_cast<uint32_t>(f1.pbit), 1);
    for (int i = 0; i < 16; ++i) w.put(idx[i], (i == 0 || i == kAnchor2[partition]) ? 2 : 3);
    std::memcpy(out.bytes, w.bytes, 16);
    return out;
}

/// The `count` partitions whose two subsets are tightest around their means (ties: lower number first).
int rankPartitions(const Block& blk, int count, int* out) {
    struct Entry { int64_t cost; int index; };
    Entry entries[64];
    for (int p = 0; p < 64; ++p) {
        int64_t sum[2][3] = {}, sq[2] = {};
        int n[2] = {};
        for (int i = 0; i < 16; ++i) {
            const int k = (kPartition2[p] >> i) & 1;
            ++n[k];
            for (int c = 0; c < 3; ++c) {
                const int v = blk.all.v[i][c];
                sum[k][c] += v;
                sq[k] += v * v;
            }
        }
        // sum of squared deviations from the subset means, scaled by n0*n1 to stay in integers
        int64_t cost = 0;
        for (int k = 0; k < 2; ++k) {
            if (n[k] == 0) { cost = (1ll << 60); break; }
            int64_t dot = 0;
            for (int c = 0; c < 3; ++c) dot += sum[k][c] * sum[k][c];
            cost += (sq[k] * 720720 - dot * (720720 / n[k]));   // 720720 = lcm(1..16)
        }
        entries[p] = {cost, p};
    }
    std::stable_sort(entries, entries + 64, [](const Entry& a, const Entry& b) { return a.cost < b.cost; });
    for (int i = 0; i < count; ++i) out[i] = entries[i].index;
    return count;
}

void encodeBc7Block(const Block& blk, int quality, uint8_t* out) {
    Candidate best = encodeMode6(blk);
    const uint32_t gate = quality >= 2 ? 24u : 64u;
    if (quality >= 1 && best.err > gate) {
        for (int r = 0; r < 4; ++r) {
            Candidate c = encodeMode5(blk, r);
            if (c.err >= best.err) continue;
            if (blk.opaque) {   // a rotation can move an off-by-one into alpha: an opaque block must stay opaque
                uint8_t px[64];
                bc7DecodeBlock(c.bytes, px);
                bool exact = true;
                for (int i = 0; i < 16; ++i) exact = exact && px[i * 4 + 3] == 255;
                if (!exact) continue;
            }
            best = c;
        }
        if (blk.opaque && best.err > gate) {
            int parts[8];
            const int k = rankPartitions(blk, quality >= 2 ? 8 : 4, parts);
            for (int i = 0; i < k; ++i) {
                Candidate c = encodeMode1(blk, parts[i]);
                if (c.err < best.err) best = c;
            }
        }
    }
    std::memcpy(out, best.bytes, 16);
}

// ---- BC4 / BC5 -------------------------------------------------------------------------------------------------------------------

/// 8 palette values of a BC4 block: r0 > r1 gives 8 interpolated values, otherwise 6 plus 0 and 255.
void bc4Palette(int r0, int r1, int pal[8]) {
    pal[0] = r0;
    pal[1] = r1;
    if (r0 > r1) {
        for (int k = 2; k < 8; ++k) pal[k] = ((8 - k) * r0 + (k - 1) * r1 + 3) / 7;
    } else {
        for (int k = 2; k < 6; ++k) pal[k] = ((6 - k) * r0 + (k - 1) * r1 + 2) / 5;
        pal[6] = 0;
        pal[7] = 255;
    }
}

uint32_t bc4Assign(const uint8_t* v, int r0, int r1, uint8_t* idx) {
    int pal[8];
    bc4Palette(r0, r1, pal);
    uint32_t total = 0;
    for (int i = 0; i < 16; ++i) {
        int best = 0;
        uint32_t bestErr = 0xffffffffu;
        for (int k = 0; k < 8; ++k) {
            const int d = static_cast<int>(v[i]) - pal[k];
            const uint32_t e = static_cast<uint32_t>(d * d);
            if (e < bestErr) {
                bestErr = e;
                best = k;
            }
        }
        idx[i] = static_cast<uint8_t>(best);
        total += bestErr;
    }
    return total;
}

void bc4Encode(const uint8_t* v, uint8_t* out) {
    int lo = 255, hi = 0;
    bool hasExtreme = false, hasInner = false;
    int innerLo = 255, innerHi = 0;
    for (int i = 0; i < 16; ++i) {
        lo = std::min<int>(lo, v[i]);
        hi = std::max<int>(hi, v[i]);
        if (v[i] == 0 || v[i] == 255) {
            hasExtreme = true;
        } else {
            hasInner = true;
            innerLo = std::min<int>(innerLo, v[i]);
            innerHi = std::max<int>(innerHi, v[i]);
        }
    }
    int best0 = lo, best1 = hi;
    uint8_t bestIdx[16] = {};
    uint32_t bestErr = 0xffffffffu;
    auto tryMode = [&](int r0, int r1, bool eight) {
        // `eight`: r0 > r1 (8 interpolated values); otherwise r0 <= r1 (6 values + 0 and 255)
        for (int round = 0; round < 4; ++round) {
            if (eight ? r0 <= r1 : r0 > r1) return;
            uint8_t idx[16];
            const uint32_t err = bc4Assign(v, r0, r1, idx);
            if (err < bestErr) {
                bestErr = err;
                best0 = r0;
                best1 = r1;
                std::memcpy(bestIdx, idx, 16);
            }
            if (err == 0) return;
            // least squares on the weights of the chosen palette entries (entries 6 and 7 of the 6-value mode are fixed and skipped)
            double alpha = 0, beta = 0, gamma = 0, s0 = 0, s1 = 0;
            for (int i = 0; i < 16; ++i) {
                const int k = idx[i];
                if (!eight && k >= 6) continue;
                const double a = k == 0 ? 0.0 : k == 1 ? 1.0 : static_cast<double>(k - 1) / (eight ? 7.0 : 5.0);
                const double b = 1.0 - a;
                alpha += b * b;
                beta += a * b;
                gamma += a * a;
                s0 += b * v[i];
                s1 += a * v[i];
            }
            const double det = alpha * gamma - beta * beta;
            if (det < 1e-6) return;
            int n0 = clampi(static_cast<int>(std::lround((gamma * s0 - beta * s1) / det)), 0, 255);
            int n1 = clampi(static_cast<int>(std::lround((alpha * s1 - beta * s0) / det)), 0, 255);
            if (n0 == r0 && n1 == r1) return;
            r0 = n0;
            r1 = n1;
        }
    };
    if (lo == hi) {
        best0 = best1 = lo;
        std::memset(bestIdx, 0, 16);   // r0 == r1 selects the 6-value mode: palette entry 0 is r0 itself
        bestErr = 0;
    } else {
        tryMode(hi, lo, true);
        if (hasExtreme && hasInner && innerLo < innerHi) tryMode(innerLo, innerHi, false);
        if (hasExtreme && hasInner && innerLo == innerHi) tryMode(innerLo, innerLo, false);
    }
    uint64_t bits = 0;
    for (int i = 0; i < 16; ++i) bits |= static_cast<uint64_t>(bestIdx[i]) << (3 * i);
    out[0] = static_cast<uint8_t>(best0);
    out[1] = static_cast<uint8_t>(best1);
    for (int i = 0; i < 6; ++i) out[2 + i] = static_cast<uint8_t>((bits >> (8 * i)) & 0xff);
}

void bc4Decode(const uint8_t* block, uint8_t out[16]) {
    int pal[8];
    bc4Palette(block[0], block[1], pal);
    uint64_t bits = 0;
    for (int i = 0; i < 6; ++i) bits |= static_cast<uint64_t>(block[2 + i]) << (8 * i);
    for (int i = 0; i < 16; ++i) out[i] = static_cast<uint8_t>(pal[(bits >> (3 * i)) & 7]);
}

// ---- level driver ----------------------------------------------------------------------------------------------------------------

/// Runs fn(row) for every block row on a pool of threads. Rows are independent, so the result does not depend on the schedule.
template <typename Fn>
void forEachRow(uint32_t rows, uint64_t work, unsigned threads, Fn&& fn) {
    unsigned count = threads ? threads : std::max(1u, std::thread::hardware_concurrency());
    if (work < 64 * 1024) count = 1;   // tiny levels: threads cost more than they save
    count = std::min<unsigned>(count, rows);
    if (count <= 1) {
        for (uint32_t r = 0; r < rows; ++r) fn(r);
        return;
    }
    std::atomic<uint32_t> next{0};
    std::vector<std::thread> pool;
    pool.reserve(count - 1);
    auto worker = [&] {
        for (;;) {
            const uint32_t r = next.fetch_add(1);
            if (r >= rows) break;
            fn(r);
        }
    };
    for (unsigned t = 1; t < count; ++t) pool.emplace_back(worker);
    worker();
    for (auto& t : pool) t.join();
}

inline const uint8_t* texel(const uint8_t* rgba, uint32_t w, uint32_t h, uint32_t x, uint32_t y) {
    return rgba + (static_cast<size_t>(std::min(y, h - 1)) * w + std::min(x, w - 1)) * 4;
}

}  // namespace

// ---- public ----------------------------------------------------------------------------------------------------------------------

const char* bcName(BcFormat format) {
    switch (format) {
        case BcFormat::Bc7: return "bc7";
        case BcFormat::Bc5: return "bc5";
        case BcFormat::Bc4: return "bc4";
    }
    return "bc7";
}

bool bcFromName(std::string_view name, BcFormat& format) {
    if (name == "bc7") format = BcFormat::Bc7;
    else if (name == "bc5") format = BcFormat::Bc5;
    else if (name == "bc4") format = BcFormat::Bc4;
    else return false;
    return true;
}

uint32_t bcBlockBytes(BcFormat format) { return format == BcFormat::Bc4 ? 8u : 16u; }

uint64_t bcLevelBytes(BcFormat format, uint32_t width, uint32_t height) {
    return static_cast<uint64_t>((width + 3) / 4) * ((height + 3) / 4) * bcBlockBytes(format);
}

uint64_t bcChainBytes(BcFormat format, uint32_t width, uint32_t height, uint32_t levels) {
    uint64_t total = 0;
    for (uint32_t i = 0; i < levels; ++i, width = std::max(1u, width >> 1), height = std::max(1u, height >> 1)) total += bcLevelBytes(format, width, height);
    return total;
}

void bcEncodeLevel(BcFormat format, const uint8_t* rgba, uint32_t width, uint32_t height, uint8_t* out, const BcOptions& options) {
    const uint32_t bw = (width + 3) / 4, bh = (height + 3) / 4;
    const uint32_t stride = bcBlockBytes(format);
    forEachRow(bh, static_cast<uint64_t>(bw) * bh * 16, options.threads, [&](uint32_t by) {
        for (uint32_t bx = 0; bx < bw; ++bx) {
            uint8_t* dst = out + (static_cast<size_t>(by) * bw + bx) * stride;
            const uint8_t* px[16];
            for (uint32_t i = 0; i < 16; ++i) px[i] = texel(rgba, width, height, bx * 4 + (i & 3), by * 4 + (i >> 2));
            if (format == BcFormat::Bc7) {
                Block blk;
                blk.all.n = 16;
                for (int i = 0; i < 16; ++i) {
                    for (int c = 0; c < 4; ++c) blk.all.v[i][c] = px[i][c];
                    if (px[i][3] != 255) blk.opaque = false;
                }
                encodeBc7Block(blk, options.quality, dst);
            } else {
                uint8_t chan[16];
                for (int i = 0; i < 16; ++i) chan[i] = px[i][0];
                bc4Encode(chan, dst);
                if (format == BcFormat::Bc5) {
                    for (int i = 0; i < 16; ++i) chan[i] = px[i][1];
                    bc4Encode(chan, dst + 8);
                }
            }
        }
    });
}

std::vector<uint8_t> bcEncodeChain(BcFormat format, const uint8_t* rgbaChain, uint32_t width, uint32_t height, uint32_t levels, const BcOptions& options) {
    std::vector<uint8_t> out(static_cast<size_t>(bcChainBytes(format, width, height, levels)));
    size_t srcOffset = 0, dstOffset = 0;
    uint32_t w = width, h = height;
    for (uint32_t level = 0; level < levels; ++level) {
        bcEncodeLevel(format, rgbaChain + srcOffset, w, h, out.data() + dstOffset, options);
        srcOffset += static_cast<size_t>(w) * h * 4;
        dstOffset += static_cast<size_t>(bcLevelBytes(format, w, h));
        w = std::max(1u, w >> 1);
        h = std::max(1u, h >> 1);
    }
    return out;
}

bool bc7DecodeBlock(const uint8_t* block, uint8_t rgba[64]) {
    BitReader r{block};
    int mode = 0;
    while (mode < 8 && r.get(1) == 0) ++mode;
    auto magenta = [&] {
        for (int i = 0; i < 16; ++i) {
            rgba[i * 4 + 0] = 255;
            rgba[i * 4 + 1] = 0;
            rgba[i * 4 + 2] = 255;
            rgba[i * 4 + 3] = 255;
        }
        return false;
    };
    if (mode == 6) {
        int e[2][4];
        int q[4][2];
        for (int c = 0; c < 4; ++c) {
            q[c][0] = static_cast<int>(r.get(7));
            q[c][1] = static_cast<int>(r.get(7));
        }
        const int pb0 = static_cast<int>(r.get(1)), pb1 = static_cast<int>(r.get(1));
        for (int c = 0; c < 4; ++c) {
            e[0][c] = q[c][0] * 2 + pb0;
            e[1][c] = q[c][1] * 2 + pb1;
        }
        for (int i = 0; i < 16; ++i) {
            const int idx = static_cast<int>(r.get(i == 0 ? 3 : 4));
            for (int c = 0; c < 4; ++c) rgba[i * 4 + c] = static_cast<uint8_t>(lerp64(e[0][c], e[1][c], kW4[idx]));
        }
        return true;
    }
    if (mode == 5) {
        const int rotation = static_cast<int>(r.get(2));
        int q[3][2], a[2];
        for (int c = 0; c < 3; ++c) {
            q[c][0] = static_cast<int>(r.get(7));
            q[c][1] = static_cast<int>(r.get(7));
        }
        a[0] = static_cast<int>(r.get(8));
        a[1] = static_cast<int>(r.get(8));
        int ci[16], ai[16];
        for (int i = 0; i < 16; ++i) ci[i] = static_cast<int>(r.get(i == 0 ? 1 : 2));
        for (int i = 0; i < 16; ++i) ai[i] = static_cast<int>(r.get(i == 0 ? 1 : 2));
        for (int i = 0; i < 16; ++i) {
            int p[4];
            for (int c = 0; c < 3; ++c) p[c] = lerp64(expand7(q[c][0]), expand7(q[c][1]), kW2[ci[i]]);
            p[3] = lerp64(a[0], a[1], kW2[ai[i]]);
            if (rotation) std::swap(p[rotation - 1], p[3]);
            for (int c = 0; c < 4; ++c) rgba[i * 4 + c] = static_cast<uint8_t>(p[c]);
        }
        return true;
    }
    if (mode == 1) {
        const int partition = static_cast<int>(r.get(6));
        int q[3][4];
        for (int c = 0; c < 3; ++c)
            for (int k = 0; k < 4; ++k) q[c][k] = static_cast<int>(r.get(6));
        const int pb[2] = {static_cast<int>(r.get(1)), static_cast<int>(r.get(1))};
        int e[2][2][3];   // [subset][endpoint][channel]
        for (int s = 0; s < 2; ++s)
            for (int k = 0; k < 2; ++k)
                for (int c = 0; c < 3; ++c) e[s][k][c] = expand7((q[c][s * 2 + k] << 1) | pb[s]);
        for (int i = 0; i < 16; ++i) {
            const int s = (kPartition2[partition] >> i) & 1;
            const int idx = static_cast<int>(r.get((i == 0 || i == kAnchor2[partition]) ? 2 : 3));
            for (int c = 0; c < 3; ++c) rgba[i * 4 + c] = static_cast<uint8_t>(lerp64(e[s][0][c], e[s][1][c], kW3[idx]));
            rgba[i * 4 + 3] = 255;
        }
        return true;
    }
    return magenta();
}

bool bcDecodeLevel(BcFormat format, const uint8_t* blocks, uint32_t width, uint32_t height, uint8_t* rgba) {
    const uint32_t bw = (width + 3) / 4, bh = (height + 3) / 4;
    const uint32_t stride = bcBlockBytes(format);
    bool ok = true;
    for (uint32_t by = 0; by < bh; ++by) {
        for (uint32_t bx = 0; bx < bw; ++bx) {
            const uint8_t* src = blocks + (static_cast<size_t>(by) * bw + bx) * stride;
            uint8_t px[64];
            if (format == BcFormat::Bc7) {
                ok = bc7DecodeBlock(src, px) && ok;
            } else {
                uint8_t r[16], g[16] = {};
                bc4Decode(src, r);
                if (format == BcFormat::Bc5) bc4Decode(src + 8, g);
                for (int i = 0; i < 16; ++i) {
                    px[i * 4 + 0] = r[i];
                    px[i * 4 + 1] = g[i];
                    px[i * 4 + 2] = 0;
                    px[i * 4 + 3] = 255;
                }
            }
            for (uint32_t i = 0; i < 16; ++i) {
                const uint32_t x = bx * 4 + (i & 3), y = by * 4 + (i >> 2);
                if (x < width && y < height) std::memcpy(rgba + (static_cast<size_t>(y) * width + x) * 4, px + i * 4, 4);
            }
        }
    }
    return ok;
}

}  // namespace nova::asset
