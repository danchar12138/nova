#pragma once

// Native virtualized geometry API as seen by scripts (see gpu_api.h for the annotation rules). The container format is in
// nova/asset/vgeo.h; lib/nova/render/vgeo.ts owns the GPU side (page pool, traversal, raster).

#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::script::api {

// @struct
struct VgContainerInfo {
    uint32_t id = 0;
    uint32_t meshCount = 0;
    uint32_t clusterCount = 0;
    uint32_t childCount = 0;
    uint32_t pageCount = 0;
    uint32_t pageBytes = 0;
    double triangles = 0;    // finest level triangles of all meshes
    double fileBytes = 0;
};

// @struct
struct VgBakeResult {
    std::string path;
    uint32_t meshes = 0;
    double triangles = 0;
    double bytes = 0;
    double seconds = 0;
    bool cached = false;
};

// @struct
struct VgPageLoad {
    uint32_t page = 0;
    uint32_t slot = 0;
};

// @struct
struct VgPageResult {
    uint32_t page = 0;
    uint32_t slot = 0;
    std::string errorCode;   // empty on success
    std::string message;
};

// @struct
struct VgBenchResult {
    std::string backend;     // "directstorage" or "cpu"
    uint32_t pages = 0;
    double rawBytes = 0;     // bytes delivered into the pool (after decompression)
    double storedBytes = 0;  // bytes read from the file
    double seconds = 0;
    double gbPerSecond = 0;  // rawBytes / seconds
};

// @fn
/// Picks how pages reach the pool: "auto" (DirectStorage when dstorage.dll and the pool buffer allow it, else the CPU path), "directstorage" or
/// "cpu". Returns the backend in use. Call only when no requests are pending.
Result<std::string> vgSetBackend(uint32_t id, const std::string& backend, uint64_t poolBuffer);

// @fn
/// Loads `count` pages (round robin over the container, into pool slots 0..poolSlots-1) as fast as possible with the given backend, waits for them
/// and reports the throughput. A measurement tool: the pool contents are not meaningful afterwards.
Result<VgBenchResult> vgBenchLoad(uint32_t id, uint64_t poolBuffer, uint32_t count, uint32_t poolSlots, const std::string& backend);

// @fn
/// Bakes procedural meshes (kind "rock" | "knot" | "terrain", see nova/asset/vgeo.h) into one container file under <project>/.nova/.
/// The three arrays have one element per mesh. The actual file path in the result includes a key for the ordered inputs and compression.
/// Identical requests reuse that file. `threads` 0 = all cores, bounded by mesh count.
Result<VgBakeResult> vgBakeProcedural(const std::string& path, const std::vector<std::string>& kinds, const std::vector<uint32_t>& seeds,
                                      const std::vector<uint32_t>& triangles, bool compress, uint32_t threads);

// @fn
/// Bakes authored meshes into one container under <project>/.nova/. `positions` (float3), `normals` (float3, or empty for none), `uvs` (float2, or empty)
/// and `indices` (uint32) hold all meshes one after the other; `vertexCounts` and `indexCounts` cut them. The container name gets a hash of the
/// raster data, mesh boundaries and compression appended. The real path is in the result. Identical requests reuse that file.
/// `threads` 0 = all cores, bounded by mesh count.
Result<VgBakeResult> vgBakeMeshes(const std::string& path, std::span<const uint8_t> positions, std::span<const uint8_t> normals, std::span<const uint8_t> uvs,
                                  std::span<const uint8_t> indices, const std::vector<uint32_t>& vertexCounts, const std::vector<uint32_t>& indexCounts,
                                  bool compress, uint32_t threads);

// @fn
/// As vgBakeMeshes, with one mask per mesh: 1 = UV1 float2, 2 = linear RGBA float4, 4 = tangent xyzw float4.
/// Interleave only the enabled fields per vertex in that order, then concatenate meshes. Attribute values are dimensionless.
Result<VgBakeResult> vgBakeMeshStreams(const std::string& path, std::span<const uint8_t> positions, std::span<const uint8_t> normals,
                                      std::span<const uint8_t> uvs, std::span<const uint8_t> indices, const std::vector<uint32_t>& vertexCounts,
                                      const std::vector<uint32_t>& indexCounts, bool compress, uint32_t threads,
                                      const std::vector<uint32_t>& masks, std::span<const uint8_t> attributes);

// @struct
struct VgRayRemap {
    std::vector<uint8_t> sourceVertices;   // uint32 source vertex for each compacted vertex
    std::vector<uint8_t> indices;          // uint32 triangle indices into the compacted vertices
};

// @struct
struct VgRaySource {
    std::vector<uint8_t> positions;   // float3, metres
    std::vector<uint8_t> normals;     // float3, empty when computed from the triangles by the caller
    std::vector<uint8_t> uvs;         // float2, unitless UV0
    std::vector<uint8_t> indices;     // uint32 triangle indices
};

// @fn
/// Simplifies one authored mesh once, returning the matching compacted vertex mapping and triangle indices.
/// Positions are float3 in metres. Indices are uint32 triples. Use the map to preserve any project vertex attributes.
Result<VgRayRemap> vgRayRemap(std::span<const uint8_t> positions, std::span<const uint8_t> indices, uint32_t targetTriangles);

// @fn
/// Generates one procedural ray mesh with its original UV0 and indices in one call, using the same inputs as vgBakeProcedural.
Result<VgRaySource> vgRaySource(const std::string& kind, uint32_t seed, uint32_t triangles);

// @fn
/// A coarse version of an authored mesh (about `targetTriangles` triangles) for the ray tracer. `part` is "positions", "normals", "indices"
/// or "sourceVertices" (uint32 original vertex index per compacted vertex, for retaining arbitrary vertex attributes).
Result<std::vector<uint8_t>> vgSimplifyMesh(std::span<const uint8_t> positions, std::span<const uint8_t> normals, std::span<const uint8_t> indices,
                                            uint32_t targetTriangles, const std::string& part);

// @fn
/// One part ("positions" float3, "normals" float3 or empty, "uvs" float2, "indices" uint32) of a procedural mesh of about `triangles` triangles: the stand-in the
/// ray tracer uses for a virtual mesh (a coarse version of the same shape; see VirtualMesh.rayProxy).
Result<std::vector<uint8_t>> vgProxyMesh(const std::string& kind, uint32_t seed, uint32_t triangles, const std::string& part);

// @fn
/// Opens a container; the tables are read into memory.
Result<VgContainerInfo> vgOpen(const std::string& path);

// @fn
/// Raw bytes of a table: "meshes" (VgMesh, 80 bytes each), "clusters" (VgCluster, 64), "children" (uint32), "pages" (VgPageEntry, 24).
Result<std::vector<uint8_t>> vgTable(uint32_t id, const std::string& name);

// @fn
/// Starts loading pages (asynchronously) into the slots of the page pool buffer (slot * pageBytes). Use vgPollResults or vgPoll. Page and slot bounds are checked before submission.
Result<void> vgLoadPages(uint32_t id, uint64_t poolBuffer, const std::vector<uint32_t>& pages, const std::vector<uint32_t>& slots);

// @fn
/// Like vgLoadPages but reads on CPU and records the copy in graphics command order, for slots just used by an earlier draw.
Result<void> vgLoadOrdered(uint32_t id, uint64_t poolBuffer, const std::vector<uint32_t>& pages, const std::vector<uint32_t>& slots);

// @fn
/// Reports up to `maxPages` completions, including failures. Only records without an errorCode may become resident.
/// Shares the completion queue with vgPoll; choose one consumer per container. Keep the pool live until pending reaches zero.
Result<std::vector<VgPageResult>> vgPollResults(uint32_t id, uint32_t maxPages);

// @fn
/// Returns up to `maxPages` successes. A failed page throws on its own poll; later pages stay pending.
Result<std::vector<VgPageLoad>> vgPoll(uint32_t id, uint32_t maxPages);

// @fn
/// Number of page loads that were requested and not yet reported by vgPoll.
uint32_t vgPending(uint32_t id);

// @fn
/// Releases a container.
Result<void> vgClose(uint32_t id);

}  // namespace nova::script::api
