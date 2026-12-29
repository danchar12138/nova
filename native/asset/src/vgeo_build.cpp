// Cluster LOD DAG builder (see include/nova/asset/vgeo.h for the structure and the invariants).

#include <algorithm>
#include <cfloat>
#include <cmath>
#include <cstring>
#include <format>
#include <numeric>

#include "meshoptimizer.h"
#include "nova/asset/vgeo.h"
#include "vertex_half.h"

namespace nova::asset {
namespace {

struct Sphere {
    float c[3] = {0, 0, 0};
    float r = 0;
};

Sphere mergeSpheres(const Sphere& a, const Sphere& b) {
    const float d[3] = {b.c[0] - a.c[0], b.c[1] - a.c[1], b.c[2] - a.c[2]};
    const float dist = std::sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]);
    if (dist + b.r <= a.r) return a;
    if (dist + a.r <= b.r) return b;
    Sphere o;
    const float r = (dist + a.r + b.r) * 0.5f;
    const float t = dist > 0 ? (r - a.r) / dist : 0.0f;
    for (int i = 0; i < 3; ++i) o.c[i] = a.c[i] + d[i] * t;
    o.r = r * 1.00001f + 1e-6f;
    return o;
}

struct WorkCluster {
    std::vector<uint32_t> verts;   // mesh vertex indices
    std::vector<uint8_t> tris;     // 3 local indices per triangle
    Sphere bounds;
    Sphere lodSphere;
    float lodError = 0;
    int32_t group = -1;            // producer group
    int32_t consumer = -1;         // group that consumed this cluster
    bool first = false;
    bool leaf = false;
    bool relaxed = false;
    uint32_t page = 0, offset = 0;
};

struct WorkGroup {
    std::vector<uint32_t> inputs;
    uint32_t level = 0;
    bool relaxed = false;
    uint32_t childStart = 0;
};

uint32_t octEncode(float x, float y, float z) {
    const float l = std::fabs(x) + std::fabs(y) + std::fabs(z);
    if (l <= 0) return 0;
    float u = x / l, v = y / l;
    if (z < 0) {
        const float ou = u, ov = v;
        u = (1.0f - std::fabs(ov)) * (ou >= 0 ? 1.0f : -1.0f);
        v = (1.0f - std::fabs(ou)) * (ov >= 0 ? 1.0f : -1.0f);
    }
    auto snorm = [](float f) { return static_cast<uint32_t>(static_cast<uint16_t>(static_cast<int16_t>(std::lround(std::clamp(f, -1.0f, 1.0f) * 32767.0f)))); };
    return snorm(u) | (snorm(v) << 16);
}

Sphere boundsOf(const float* positions, const std::vector<uint32_t>& verts) {
    float lo[3] = {FLT_MAX, FLT_MAX, FLT_MAX}, hi[3] = {-FLT_MAX, -FLT_MAX, -FLT_MAX};
    for (uint32_t v : verts)
        for (int i = 0; i < 3; ++i) {
            lo[i] = std::min(lo[i], positions[v * 3 + i]);
            hi[i] = std::max(hi[i], positions[v * 3 + i]);
        }
    Sphere s;
    for (int i = 0; i < 3; ++i) s.c[i] = (lo[i] + hi[i]) * 0.5f;
    float r2 = 0;
    for (uint32_t v : verts) {
        float d2 = 0;
        for (int i = 0; i < 3; ++i) {
            const float d = positions[v * 3 + i] - s.c[i];
            d2 += d * d;
        }
        r2 = std::max(r2, d2);
    }
    s.r = std::sqrt(r2) * 1.00001f + 1e-6f;
    return s;
}

/// Splits an index list into clusters (appended to `out`); returns the ids of the new clusters.
std::vector<uint32_t> splitIntoClusters(const std::vector<uint32_t>& indices, const float* positions, size_t vertexCount,
                                        std::vector<WorkCluster>& out) {
    constexpr size_t kMinTriangles = 64;
    const size_t bound = meshopt_buildMeshletsBound(indices.size(), kVgClusterVertices, kMinTriangles);
    std::vector<meshopt_Meshlet> meshlets(bound);
    std::vector<uint32_t> mv(indices.size());
    std::vector<uint8_t> mt(indices.size());
    const size_t n = meshopt_buildMeshletsSpatial(meshlets.data(), mv.data(), mt.data(), indices.data(), indices.size(), positions, vertexCount,
                                                  sizeof(float) * 3, kVgClusterVertices, kMinTriangles, kVgClusterTriangles, 0.5f);
    std::vector<uint32_t> ids;
    for (size_t i = 0; i < n; ++i) {
        const meshopt_Meshlet& m = meshlets[i];
        meshopt_optimizeMeshlet(&mv[m.vertex_offset], &mt[m.triangle_offset], m.triangle_count, m.vertex_count);
        WorkCluster c;
        c.verts.assign(mv.begin() + m.vertex_offset, mv.begin() + m.vertex_offset + m.vertex_count);
        c.tris.assign(mt.begin() + m.triangle_offset, mt.begin() + m.triangle_offset + m.triangle_count * 3);
        c.bounds = boundsOf(positions, c.verts);
        c.lodSphere = c.bounds;
        ids.push_back(static_cast<uint32_t>(out.size()));
        out.push_back(std::move(c));
    }
    return ids;
}

void computeNormals(VgSource& s) {
    const size_t vc = s.positions.size() / 3;
    s.normals.assign(vc * 3, 0.0f);
    for (size_t t = 0; t + 2 < s.indices.size(); t += 3) {
        const uint32_t a = s.indices[t], b = s.indices[t + 1], c = s.indices[t + 2];
        const float* pa = &s.positions[a * 3];
        const float* pb = &s.positions[b * 3];
        const float* pc = &s.positions[c * 3];
        const float e1[3] = {pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]};
        const float e2[3] = {pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]};
        const float n[3] = {e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]};
        for (uint32_t v : {a, b, c})
            for (int i = 0; i < 3; ++i) s.normals[v * 3 + i] += n[i];
    }
    for (size_t v = 0; v < vc; ++v) {
        float* n = &s.normals[v * 3];
        const float l = std::sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]);
        if (l > 0)
            for (int i = 0; i < 3; ++i) n[i] /= l;
        else
            n[1] = 1;
    }
}

/// Bytes of one cluster in its page: vertices, then triangles (3 bytes each), padded to 4.
std::vector<uint8_t> packCluster(const WorkCluster& c, const VgSource& s) {
    const size_t vb = c.verts.size() * kVgVertexBytes;
    const size_t total = (vb + c.tris.size() + 3) & ~size_t(3);
    const size_t extra = vgExtraFloats(s.attributeMask);
    std::vector<uint8_t> out(total + c.verts.size() * extra * sizeof(float), 0);
    uint8_t* p = out.data();
    for (uint32_t v : c.verts) {
        std::memcpy(p, &s.positions[v * 3], 12);
        const uint32_t n = octEncode(s.normals[v * 3], s.normals[v * 3 + 1], s.normals[v * 3 + 2]);
        std::memcpy(p + 12, &n, 4);
        const float u = s.uvs.empty() ? 0.0f : s.uvs[v * 2], w = s.uvs.empty() ? 0.0f : s.uvs[v * 2 + 1];
        const uint32_t uv = toHalf(u) | (static_cast<uint32_t>(toHalf(w)) << 16);
        std::memcpy(p + 16, &uv, 4);
        p += kVgVertexBytes;
    }
    std::memcpy(p, c.tris.data(), c.tris.size());
    if (extra) {
        p = out.data() + total;
        for (uint32_t v : c.verts) {
            std::memcpy(p, s.attributes.data() + v * extra, extra * sizeof(float));
            p += extra * sizeof(float);
        }
    }
    return out;
}

// Ray proxies and raster clusters consume the same source streams. Only the ray
// hierarchy may stop above its target to keep all varying-alpha triangles intact.
struct SurfaceMetric {
    std::vector<float> values, weights;
    std::vector<uint8_t> locks;

    explicit SurfaceMetric(const VgSource& src) {
        const size_t vertices = src.positions.size() / 3;
        const size_t extra = vgExtraFloats(src.attributeMask);
        weights = {0.4f, 0.4f, 0.4f, 0.1f, 0.1f};
        if (src.attributeMask & kVgUv1)
            weights.insert(weights.end(), {0.1f, 0.1f});
        if (src.attributeMask & kVgColor)
            weights.insert(weights.end(), {0.1f, 0.1f, 0.1f, 0.5f});
        if (src.attributeMask & kVgTangent)
            weights.insert(weights.end(), {0.1f, 0.1f, 0.1f, 0.25f});
        values.resize(vertices * weights.size());
        for (size_t v = 0; v < vertices; ++v) {
            float* a = values.data() + v * weights.size();
            if (!src.normals.empty())
                std::copy_n(src.normals.data() + 3 * v, 3, a);
            if (!src.uvs.empty())
                std::copy_n(src.uvs.data() + 2 * v, 2, a + 3);
            if (extra)
                std::copy_n(src.attributes.data() + extra * v, extra, a + 5);
        }
        if (src.attributeMask & kVgColor) {
            const size_t channel = ((src.attributeMask & kVgUv1) ? 2u : 0u) + 3;
            auto alpha = [&](uint32_t v) { return src.attributes[extra * v + channel]; };
            for (size_t t = 0; t < src.indices.size(); t += 3) {
                const auto a = src.indices[t], b = src.indices[t + 1], c = src.indices[t + 2];
                if (alpha(a) == alpha(b) && alpha(a) == alpha(c))
                    continue;
                if (locks.empty())
                    locks.resize(vertices);
                locks[a] = locks[b] = locks[c] = meshopt_SimplifyVertex_Lock;
            }
        }
    }

    size_t reduce(std::vector<uint32_t>& output, const std::vector<uint32_t>& indices, const VgSource& src,
                  size_t triangles, unsigned options, float& error, bool protect = true) const {
        if (protect && !locks.empty())
            options |= meshopt_SimplifyLockBorder;
        return meshopt_simplifyWithAttributes(
            output.data(), indices.data(), indices.size(), src.positions.data(), src.positions.size() / 3,
            3 * sizeof(float), values.data(), weights.size() * sizeof(float), weights.data(), weights.size(),
            !protect || locks.empty() ? nullptr : locks.data(), triangles * 3, FLT_MAX, options, &error);
    }
};

}  // namespace

Result<VgBuiltMesh> buildVgMesh(const VgSource& input) {
    if (input.positions.empty() || input.indices.size() < 3 || input.indices.size() % 3 != 0)
        return makeError(err::ASSET_1, "virtual geometry needs an indexed triangle mesh");
    const size_t vertexCount = input.positions.size() / 3;
    if (input.positions.size() % 3 || (!input.normals.empty() && input.normals.size() != input.positions.size()) ||
        (!input.uvs.empty() && input.uvs.size() != vertexCount * 2))
        return makeError(err::ASSET_1, "virtual geometry requires float3 positions, optional float3 normals and optional float2 UVs");
    if ((input.attributeMask & ~(kVgUv1 | kVgColor | kVgTangent)) || input.attributes.size() != vertexCount * vgExtraFloats(input.attributeMask))
        return makeError(err::ASSET_1, "virtual geometry: invalid vertex attribute layout");
    for (float value : input.attributes)
        if (!std::isfinite(value)) return makeError(err::ASSET_1, "virtual geometry: non-finite vertex attribute");
    for (float value : input.uvs)
        if (!std::isfinite(value) || std::fabs(value) > 65504.0f)
            return makeError(err::ASSET_1, "virtual geometry UVs must be finite and in the binary16 range [-65504, 65504]");
    for (uint32_t i : input.indices)
        if (i >= vertexCount) return makeError(err::ASSET_1, "virtual geometry: index out of range");

    VgSource src = input;
    if (src.normals.size() != vertexCount * 3) computeNormals(src);
    const float* positions = src.positions.data();

    const SurfaceMetric metric(src);

    std::vector<WorkCluster> cl;
    std::vector<WorkGroup> groups;
    std::vector<uint32_t> current = splitIntoClusters(src.indices, positions, vertexCount, cl);
    for (uint32_t c : current) {
        cl[c].leaf = true;
        cl[c].first = true;
    }
    uint32_t level = 0;

    while (current.size() > 1) {
        if (level >= 64) return makeError(err::ASSET_1, "virtual geometry: the LOD hierarchy did not converge");
        const size_t clusterBase = cl.size();
        const size_t groupBase = groups.size();
        bool forced = false;
        std::vector<uint32_t> next;
        for (int attempt = 0; attempt < 2; ++attempt) {
            std::vector<uint32_t> partition(current.size(), 0);
            size_t groupCount = 1;
            if (!forced && current.size() > 6) {
                std::vector<uint32_t> all, counts;
                for (uint32_t c : current) {
                    all.insert(all.end(), cl[c].verts.begin(), cl[c].verts.end());
                    counts.push_back(static_cast<uint32_t>(cl[c].verts.size()));
                }
                groupCount = meshopt_partitionClusters(partition.data(), all.data(), all.size(), counts.data(), current.size(), positions, vertexCount,
                                                      sizeof(float) * 3, 4);
            }
            std::vector<std::vector<uint32_t>> buckets(groupCount);
            for (size_t i = 0; i < current.size(); ++i) buckets[partition[i]].push_back(current[i]);

            next.clear();
            for (auto& inputs : buckets) {
                if (inputs.empty()) continue;
                std::vector<uint32_t> merged;
                Sphere sphere = cl[inputs[0]].lodSphere;
                float childError = 0;
                for (uint32_t c : inputs) {
                    const WorkCluster& k = cl[c];
                    for (size_t t = 0; t < k.tris.size(); ++t) merged.push_back(k.verts[k.tris[t]]);
                    sphere = mergeSpheres(sphere, k.lodSphere);
                    sphere = mergeSpheres(sphere, k.bounds);
                    childError = std::max(childError, k.lodError);
                }
                const size_t inTris = merged.size() / 3;
                size_t targetTris = std::max<size_t>(1, inTris / 2);
                if (forced) targetTris = std::min<size_t>(targetTris, kVgClusterTriangles);
                std::vector<uint32_t> simplified(merged.size());
                float err = 0;
                unsigned options = meshopt_SimplifySparse | meshopt_SimplifyErrorAbsolute;
                if (groupCount > 1) options |= meshopt_SimplifyLockBorder;
                size_t outCount = metric.reduce(simplified, merged, src, targetTris, options, err);
                // Streaming requires a single coarse root. If a protected group cannot shrink,
                // charge its full diameter so traversal refines it as soon as pages are resident.
                const bool relaxed = !metric.locks.empty() && (outCount * 10 > merged.size() * 9 || forced);
                if (relaxed)
                    outCount = metric.reduce(simplified, merged, src, targetTris, options, err, false);
                if (outCount * 10 > merged.size() * 9 && inputs.size() > 1) {
                    // Stuck (e.g. locked borders everywhere): fall back to the sloppy simplifier with the border locked.
                    std::vector<uint8_t> lock(vertexCount, 0);
                    if (groupCount > 1) {
                        // Mark vertices on the group's open border by counting edge uses.
                        std::vector<uint32_t> idx = merged;
                        for (size_t t = 0; t + 2 < idx.size(); t += 3)
                            for (int e = 0; e < 3; ++e) {
                                const uint32_t a = idx[t + e], b = idx[t + (e + 1) % 3];
                                bool shared = false;
                                for (size_t u = 0; u + 2 < idx.size() && !shared; u += 3) {
                                    if (u == t) continue;
                                    for (int f = 0; f < 3; ++f)
                                        if (idx[u + f] == b && idx[u + (f + 1) % 3] == a) { shared = true; break; }
                                }
                                if (!shared) lock[a] = lock[b] = 1;
                            }
                    }
                    float err2 = 0;
                    std::vector<uint32_t> candidate(merged.size());
                    const size_t sloppy =
                        meshopt_simplifySloppy(candidate.data(), merged.data(), merged.size(), positions, vertexCount,
                                               sizeof(float) * 3, lock.data(), targetTris * 3, FLT_MAX, &err2);
                    if (sloppy > 0 && sloppy < outCount) {
                        simplified.swap(candidate);
                        outCount = sloppy;
                        err = err2;
                    }
                }
                // An empty group would disconnect all its descendants, even at full detail.
                if (outCount == 0) {
                    simplified = merged;
                    outCount = merged.size();
                    err = 0;
                }
                simplified.resize(outCount);

                WorkGroup g;
                g.inputs = inputs;
                g.level = level;
                const int32_t gi = static_cast<int32_t>(groups.size());
                g.relaxed =
                    relaxed || std::any_of(inputs.begin(), inputs.end(), [&](uint32_t id) { return cl[id].relaxed; });
                std::vector<uint32_t> outs = splitIntoClusters(simplified, positions, vertexCount, cl);
                const float absErr = std::max({err, childError, relaxed ? 2.0f * sphere.r : 0.0f});
                for (size_t k = 0; k < outs.size(); ++k) {
                    WorkCluster& o = cl[outs[k]];
                    o.group = gi;
                    o.relaxed = g.relaxed;
                    o.lodError = absErr;
                    o.lodSphere = sphere;
                    o.first = k == 0;
                    next.push_back(outs[k]);
                }
                for (uint32_t c : inputs) cl[c].consumer = gi;
                groups.push_back(std::move(g));
            }
            if (next.size() < current.size() || forced) break;
            // No progress: undo and merge everything into one group without border locks.
            cl.resize(clusterBase);
            groups.resize(groupBase);
            for (uint32_t c : current) cl[c].consumer = -1;
            forced = true;
        }
        if (next.empty() || next.size() >= current.size())
            return makeError(err::ASSET_1, "virtual geometry: simplification made no progress");
        current = std::move(next);
        ++level;
    }

    // ---- pages: all clusters consumed by one group share a page; coarse levels first ----------------------------------------------
    const uint32_t root = current[0];
    std::vector<std::vector<uint8_t>> blobs(cl.size());
    for (size_t i = 0; i < cl.size(); ++i) blobs[i] = packCluster(cl[i], src);

    struct Unit {
        std::vector<uint32_t> clusters;
        uint32_t order;
    };
    std::vector<Unit> units;
    units.push_back({{root}, 0});
    std::vector<uint32_t> groupOrder(groups.size());
    std::iota(groupOrder.begin(), groupOrder.end(), 0u);
    std::stable_sort(groupOrder.begin(), groupOrder.end(), [&](uint32_t a, uint32_t b) { return groups[a].level > groups[b].level; });
    // Place the first protected descendants of relaxed nodes together. Keep whole input groups
    // atomic so ordinary feedback traversal still works with less memory than this cut needs.
    for (uint32_t g : groupOrder) {
        const auto& inputs = groups[g].inputs;
        const bool boundary = groups[g].relaxed &&
                              std::any_of(inputs.begin(), inputs.end(), [&](uint32_t id) { return !cl[id].relaxed; });
        units.push_back({inputs, !groups[g].relaxed ? 2u : boundary ? 1u : 0u});
    }
    std::stable_sort(units.begin(), units.end(), [](const Unit& a, const Unit& b) { return a.order < b.order; });
    uint32_t firstCoverage = UINT32_MAX, coveragePages = 0;

    VgBuiltMesh out;
    std::vector<uint8_t> page;
    auto flush = [&]() {
        if (!page.empty()) {
            out.pages.push_back(std::move(page));
            page.clear();
        }
    };
    for (const Unit& u : units) {
        size_t bytes = 0;
        for (uint32_t c : u.clusters) bytes += blobs[c].size();
        if (bytes > kVgPageBytes) return makeError(err::ASSET_1, "virtual geometry: a cluster group does not fit into a page");
        if (page.size() + bytes > kVgPageBytes) flush();
        if (u.order == 1) {
            const auto index = static_cast<uint32_t>(out.pages.size());
            firstCoverage = std::min(firstCoverage, index);
            coveragePages = index - firstCoverage + 1;
        }
        for (uint32_t c : u.clusters) {
            cl[c].page = static_cast<uint32_t>(out.pages.size());
            cl[c].offset = static_cast<uint32_t>(page.size());
            page.insert(page.end(), blobs[c].begin(), blobs[c].end());
        }
    }
    flush();

    // ---- tables ------------------------------------------------------------------------------------------------------------------------
    for (WorkGroup& g : groups) {
        g.childStart = static_cast<uint32_t>(out.children.size());
        out.children.insert(out.children.end(), g.inputs.begin(), g.inputs.end());
    }
    out.clusters.resize(cl.size());
    for (size_t i = 0; i < cl.size(); ++i) {
        const WorkCluster& c = cl[i];
        VgCluster& r = out.clusters[i];
        std::memset(&r, 0, sizeof(r));
        std::memcpy(r.bounds, c.bounds.c, 12);
        r.bounds[3] = c.bounds.r;
        std::memcpy(r.lodSphere, c.lodSphere.c, 12);
        r.lodSphere[3] = c.lodSphere.r;
        r.lodError = c.lodError;
        const uint32_t flags =
            (c.relaxed ? kVgFlagRelaxed : 0u) | (c.first ? kVgFlagFirstOutput : 0u) | (c.leaf ? kVgFlagLeaf : 0u);
        r.counts = static_cast<uint32_t>(c.tris.size() / 3) | (static_cast<uint32_t>(c.verts.size()) << 8) | (flags << 16);
        r.offset = c.offset;
        r.page = c.page;
        r.attributes = src.attributeMask;
        if (c.group >= 0) {
            r.childStart = groups[c.group].childStart;
            r.childCount = static_cast<uint32_t>(groups[c.group].inputs.size());
        }
    }
    VgMesh& m = out.mesh;
    std::memset(&m, 0, sizeof(m));
    float lo[3] = {FLT_MAX, FLT_MAX, FLT_MAX}, hi[3] = {-FLT_MAX, -FLT_MAX, -FLT_MAX};
    for (size_t v = 0; v < vertexCount; ++v)
        for (int i = 0; i < 3; ++i) {
            lo[i] = std::min(lo[i], positions[v * 3 + i]);
            hi[i] = std::max(hi[i], positions[v * 3 + i]);
        }
    float r2 = 0;
    for (int i = 0; i < 3; ++i) {
        m.boundsMin[i] = lo[i];
        m.boundsMax[i] = hi[i];
        m.center[i] = (lo[i] + hi[i]) * 0.5f;
        r2 += (hi[i] - lo[i]) * (hi[i] - lo[i]) * 0.25f;
    }
    m.radius = std::sqrt(r2);
    m.clusterCount = static_cast<uint32_t>(cl.size());
    m.rootCluster = root;
    m.pageCount = static_cast<uint32_t>(out.pages.size());
    m.pinnedPages = std::min<uint32_t>(m.pageCount, 2);
    m.coverageOffset = coveragePages ? firstCoverage : 0;
    m.coveragePages = coveragePages;
    m.triangles = static_cast<uint32_t>(src.indices.size() / 3);
    m.levels = level + 1;
    return out;
}

VgSource simplifyForProxy(const VgSource& mesh, uint32_t targetTriangles, std::vector<uint32_t>* sourceVertices) {
    if (sourceVertices) sourceVertices->clear();
    const size_t vertexCount = mesh.positions.size() / 3;
    std::vector<uint32_t> simplified(mesh.indices.size());
    size_t count = mesh.indices.size();
    if (mesh.indices.size() / 3 > targetTriangles) {
        float err = 0;
        const SurfaceMetric metric(mesh);
        count = metric.reduce(simplified, mesh.indices, mesh, targetTriangles, meshopt_SimplifySparse, err);
        simplified.resize(count);
    } else {
        simplified = mesh.indices;
    }
    // Keep only the vertices the coarse triangles use.
    std::vector<uint32_t> remap(vertexCount, ~0u);
    VgSource out;
    out.indices.reserve(simplified.size());
    const bool hasNormals = mesh.normals.size() == mesh.positions.size();
    for (uint32_t i : simplified) {
        if (remap[i] == ~0u) {
            remap[i] = static_cast<uint32_t>(out.positions.size() / 3);
            if (sourceVertices) sourceVertices->push_back(i);
            out.positions.insert(out.positions.end(), mesh.positions.begin() + i * 3, mesh.positions.begin() + i * 3 + 3);
            if (hasNormals) out.normals.insert(out.normals.end(), mesh.normals.begin() + i * 3, mesh.normals.begin() + i * 3 + 3);
        }
        out.indices.push_back(remap[i]);
    }
    return out;
}

}  // namespace nova::asset
