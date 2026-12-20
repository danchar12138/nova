#pragma once

// Virtualized geometry (PLAN 12.11): cluster LOD DAGs baked with meshoptimizer and the container file that holds them.
//
// A mesh is split into clusters of at most 128 triangles. Groups of about four clusters are merged, simplified to half the triangles with
// their border locked (so neighbouring groups never open cracks), and split into new clusters; repeating that gives a DAG whose last level
// is a single root cluster. Every cluster remembers the group that produced it (`lodError`, `lodSphere`: the error of drawing this cluster
// instead of the finer clusters of that group, and the sphere the error is measured at) and the clusters that group consumed (`children`).
// Errors never decrease and spheres never shrink from child to parent, so a screen space test on (error, sphere) is the same for every
// cluster of a group: cluster C is drawn when its producer group is accurate enough, and the traversal only gets to C when the group that
// consumed C was not. See docs/architecture/vgeo.md.
//
// Container file (NVG1): header | page data | tables (meshes, clusters, children, page directory). Cluster geometry lives in fixed size
// pages (the streaming unit); all the clusters consumed by one group are in the same page, so a group can be refined when one page is
// resident. The cluster tables are small and always resident on the GPU.

#include <cstdint>
#include <filesystem>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::asset {

inline constexpr uint32_t kVgClusterTriangles = 128;
inline constexpr uint32_t kVgClusterVertices = 128;
inline constexpr uint32_t kVgPageBytes = 128 * 1024;
inline constexpr uint32_t kVgVertexBytes = 20;   // float3 position, snorm16x2 octahedral normal, half2 uv
// NVG1 version 2 appends optional vertex streams after the padded triangle bytes of each cluster.
inline constexpr uint32_t kVgUv1 = 1u, kVgColor = 2u, kVgTangent = 4u;
inline constexpr uint32_t vgExtraFloats(uint32_t mask) {
    return ((mask & kVgUv1) ? 2u : 0u) + ((mask & kVgColor) ? 4u : 0u) + ((mask & kVgTangent) ? 4u : 0u);
}
inline constexpr uint32_t kVgNoPage = 0xffffffffu;

/// Cluster flags (high 16 bits of `counts`).
inline constexpr uint32_t kVgFlagFirstOutput = 1;   // the first cluster of its producer group: the only one that expands the group
inline constexpr uint32_t kVgFlagLeaf = 2;          // finest level: no producer group

/// 64 bytes, read by lib/shaders/nova/vgeo.slang (same layout).
struct VgCluster {
    float bounds[4];      // sphere around this cluster's own triangles
    float lodSphere[4];   // sphere of the producer group (contains the bounds of everything below)
    float lodError;       // object space error of this cluster against its group's inputs (0 for leaves)
    uint32_t counts;      // triangles | vertices << 8 | flags << 16
    uint32_t offset;      // byte offset of the cluster data inside its page
    uint32_t page;        // page (container wide); kVgNoPage for a mesh that was not placed yet
    uint32_t childStart;  // first entry of `children`: the clusters the producer group consumed
    uint32_t childCount;
    uint32_t mesh;        // container wide mesh index
    uint32_t attributes;   // zero in format version 1; kVgUv1 | kVgColor | kVgTangent in version 2
};
static_assert(sizeof(VgCluster) == 64);

/// 80 bytes.
struct VgMesh {
    float center[3];
    float radius;
    float boundsMin[3];
    uint32_t clusterStart;   // clusters of this mesh are [clusterStart, clusterStart + clusterCount)
    float boundsMax[3];
    uint32_t clusterCount;
    uint32_t rootCluster;    // the single top level cluster
    uint32_t pageStart;
    uint32_t pageCount;
    uint32_t pinnedPages;    // the first pages (coarse levels) stay resident
    uint32_t triangles;      // triangles of the finest level
    uint32_t levels;
    uint32_t reserved[2];
};
static_assert(sizeof(VgMesh) == 80);

/// Page directory entry.
struct VgPageEntry {
    uint64_t fileOffset;
    uint32_t storedBytes;   // bytes in the file
    uint32_t rawBytes;      // bytes after decompression (<= kVgPageBytes)
    uint32_t codec;         // 0 = stored, 1 = GDeflate
    uint32_t reserved;
};
static_assert(sizeof(VgPageEntry) == 24);

/// Input of the builder: an indexed triangle mesh. Normals are computed when empty; uvs default to zero.
struct VgSource {
    std::vector<float> positions;   // 3 per vertex
    std::vector<float> normals;     // 3 per vertex, or empty
    std::vector<float> uvs;         // 2 per vertex, or empty
    std::vector<uint32_t> indices;  // 3 per triangle
    uint32_t attributeMask = 0;
    std::vector<float> attributes;   // interleaved float2 UV1, float4 linear RGBA, float4 tangent; only enabled streams
};

/// A mesh baked on its own: cluster ids and pages are local (the writer rebases them).
struct VgBuiltMesh {
    VgMesh mesh{};
    std::vector<VgCluster> clusters;
    std::vector<uint32_t> children;
    std::vector<std::vector<uint8_t>> pages;
};

/// Builds the cluster DAG of one mesh. Thread safe (no shared state).
Result<VgBuiltMesh> buildVgMesh(const VgSource& source);

/// Writes a container; meshes may be added from several threads while the others are still building.
class VgWriter {
public:
    /// `compress`: store the pages GDeflate compressed (needs dstorage.dll next to the executable; falls back to stored when missing).
    VgWriter(std::filesystem::path path, bool compress);
    ~VgWriter();
    VgWriter(const VgWriter&) = delete;
    VgWriter& operator=(const VgWriter&) = delete;

    /// Appends a mesh; returns its container wide index (or an error when the file cannot be written).
    Result<uint32_t> add(VgBuiltMesh&& mesh);
    /// Writes the tables and closes the file.
    Result<void> finish();

    uint64_t bytesWritten() const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

/// A container loaded into memory (tables only; page data is read on demand).
class VgContainer {
public:
    static Result<std::shared_ptr<VgContainer>> open(const std::filesystem::path& path);

    const std::filesystem::path& path() const { return path_; }
    const std::vector<VgMesh>& meshes() const { return meshes_; }
    const std::vector<VgCluster>& clusters() const { return clusters_; }
    const std::vector<uint32_t>& children() const { return children_; }
    const std::vector<VgPageEntry>& pages() const { return pages_; }

    /// Reads one page (decompressing when needed) into `dst` (`kVgPageBytes` bytes, rest zeroed). Thread safe.
    Result<void> readPage(uint32_t page, uint8_t* dst) const;

    uint64_t triangles() const;   // finest level triangles of all meshes

private:
    std::filesystem::path path_;
    std::vector<VgMesh> meshes_;
    std::vector<VgCluster> clusters_;
    std::vector<uint32_t> children_;
    std::vector<VgPageEntry> pages_;
};

// ---- procedural meshes (the benchmark scene B3 and the tests) -------------------------------------------------------------------

/// Kinds: "rock" (noisy sphere), "knot" (a tube along a torus knot with fractal bumps), "terrain" (a height field patch with overhang-free
/// ridges). The mesh has about `triangles` triangles, is watertight where the kind is closed, and is fully determined by `seed`.
Result<VgSource> makeProceduralMesh(const std::string& kind, uint32_t seed, uint32_t triangles);

/// A coarse version of a mesh for the ray tracer: about `targetTriangles` triangles (the simplifier decides), vertices compacted. Normals are kept when given.
/// When supplied, sourceVertices is replaced with the original vertex index of each compacted vertex, in output vertex order.
VgSource simplifyForProxy(const VgSource& mesh, uint32_t targetTriangles, std::vector<uint32_t>* sourceVertices = nullptr);

}  // namespace nova::asset
