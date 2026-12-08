// Recast / Detour navigation (see nav.h and ADR 0009).

#include "nova/nav/nav.h"

#include <DetourCommon.h>
#include <DetourCrowd.h>
#include <DetourNavMesh.h>
#include <DetourNavMeshBuilder.h>
#include <DetourNavMeshQuery.h>
#include <Recast.h>

#include <algorithm>
#include <atomic>
#include <cfloat>
#include <cmath>
#include <cstring>
#include <format>
#include <map>
#include <mutex>
#include <thread>

#include "nova/core/clock.h"
#include "nova/core/log.h"

namespace nova::nav {
namespace {

constexpr unsigned short kFlagWalk = 1;
constexpr unsigned char kAreaGround = 1;
constexpr unsigned char kAreaLink = 2;
constexpr int kMaxPath = 256;

/// Recast progress goes to the debug log.
class LogContext final : public rcContext {
public:
    LogContext() : rcContext(false) {}
};

struct TileData {
    unsigned char* data = nullptr;
    int size = 0;
};

}  // namespace

struct Nav::Impl {
    struct Mesh {
        NavBuildDesc desc;
        std::array<float, 3> bmin{}, bmax{};
        int gridW = 0, gridH = 0, tilesX = 0, tilesY = 0;
        float tileWorld = 0.0f;
        dtNavMesh* mesh = nullptr;
        dtNavMeshQuery* query = nullptr;
        /// Dynamic obstacles (ordered by id: the bake is deterministic). Tiles are re-baked with the obstacle volumes marked non-walkable before the agent radius erosion.
        struct Obstacle {
            uint32_t shape = 0;
            std::array<float, 3> center{}, size{};
            float yaw = 0.0f;
        };
        std::map<uint32_t, Obstacle> obstacles;
        uint32_t nextObstacle = 1;
        ~Mesh() {
            if (query) dtFreeNavMeshQuery(query);
            if (mesh) dtFreeNavMesh(mesh);
        }
    };
    struct Crowd {
        uint32_t navId = 0;
        dtCrowd* crowd = nullptr;
        std::map<int, std::array<float, 3>> targets;
        ~Crowd() {
            if (crowd) dtFreeCrowd(crowd);
        }
    };

    std::map<uint32_t, std::unique_ptr<Mesh>> meshes;
    std::map<uint32_t, std::unique_ptr<Crowd>> crowds;
    uint32_t nextMesh = 1, nextCrowd = 1;

    /// Bakes one tile; returns the Detour data (null when the tile has no walkable area).
    static TileData bakeTile(const Mesh& m, int tx, int ty) {
        const NavBuildDesc& d = m.desc;
        LogContext ctx;
        rcConfig cfg{};
        cfg.cs = d.cellSize;
        cfg.ch = d.cellHeight;
        cfg.walkableSlopeAngle = d.agentMaxSlope;
        cfg.walkableHeight = static_cast<int>(std::ceil(d.agentHeight / d.cellHeight));
        cfg.walkableClimb = static_cast<int>(std::floor(d.agentMaxClimb / d.cellHeight));
        cfg.walkableRadius = static_cast<int>(std::ceil(d.agentRadius / d.cellSize));
        cfg.maxEdgeLen = static_cast<int>(12.0f / d.cellSize);
        cfg.maxSimplificationError = 1.3f;
        cfg.minRegionArea = rcSqr(8);
        cfg.mergeRegionArea = rcSqr(20);
        cfg.maxVertsPerPoly = 6;
        cfg.tileSize = static_cast<int>(d.tileSize);
        cfg.borderSize = cfg.walkableRadius + 3;
        cfg.width = cfg.tileSize + cfg.borderSize * 2;
        cfg.height = cfg.tileSize + cfg.borderSize * 2;
        cfg.detailSampleDist = d.cellSize * 6.0f;
        cfg.detailSampleMaxError = d.cellHeight * 1.0f;
        const float tw = m.tileWorld;
        cfg.bmin[0] = m.bmin[0] + tx * tw;
        cfg.bmin[1] = m.bmin[1];
        cfg.bmin[2] = m.bmin[2] + ty * tw;
        cfg.bmax[0] = cfg.bmin[0] + tw;
        cfg.bmax[1] = m.bmax[1];
        cfg.bmax[2] = cfg.bmin[2] + tw;
        const float border = cfg.borderSize * cfg.cs;
        cfg.bmin[0] -= border;
        cfg.bmin[2] -= border;
        cfg.bmax[0] += border;
        cfg.bmax[2] += border;

        const int nverts = static_cast<int>(d.vertices.size() / 3);
        std::vector<int> tris;
        for (size_t i = 0; i + 2 < d.indices.size(); i += 3) {
            const float* a = &d.vertices[d.indices[i] * 3];
            const float* b = &d.vertices[d.indices[i + 1] * 3];
            const float* c = &d.vertices[d.indices[i + 2] * 3];
            const float minX = std::min({a[0], b[0], c[0]}), maxX = std::max({a[0], b[0], c[0]});
            const float minZ = std::min({a[2], b[2], c[2]}), maxZ = std::max({a[2], b[2], c[2]});
            if (maxX < cfg.bmin[0] || minX > cfg.bmax[0] || maxZ < cfg.bmin[2] || minZ > cfg.bmax[2]) continue;
            tris.push_back(static_cast<int>(d.indices[i]));
            tris.push_back(static_cast<int>(d.indices[i + 1]));
            tris.push_back(static_cast<int>(d.indices[i + 2]));
        }
        const int ntris = static_cast<int>(tris.size() / 3);
        if (ntris == 0) return {};

        rcHeightfield* hf = rcAllocHeightfield();
        if (!hf || !rcCreateHeightfield(&ctx, *hf, cfg.width, cfg.height, cfg.bmin, cfg.bmax, cfg.cs, cfg.ch)) {
            rcFreeHeightField(hf);
            return {};
        }
        std::vector<unsigned char> areas(static_cast<size_t>(ntris), 0);
        rcMarkWalkableTriangles(&ctx, cfg.walkableSlopeAngle, d.vertices.data(), nverts, tris.data(), ntris, areas.data());
        rcRasterizeTriangles(&ctx, d.vertices.data(), nverts, tris.data(), areas.data(), ntris, *hf, cfg.walkableClimb);
        rcFilterLowHangingWalkableObstacles(&ctx, cfg.walkableClimb, *hf);
        rcFilterLedgeSpans(&ctx, cfg.walkableHeight, cfg.walkableClimb, *hf);
        rcFilterWalkableLowHeightSpans(&ctx, cfg.walkableHeight, *hf);

        rcCompactHeightfield* chf = rcAllocCompactHeightfield();
        rcContourSet* cset = nullptr;
        rcPolyMesh* pmesh = nullptr;
        rcPolyMeshDetail* dmesh = nullptr;
        TileData out;
        auto cleanup = [&] {
            rcFreeHeightField(hf);
            rcFreeCompactHeightfield(chf);
            rcFreeContourSet(cset);
            rcFreePolyMesh(pmesh);
            rcFreePolyMeshDetail(dmesh);
        };
        if (!chf || !rcBuildCompactHeightfield(&ctx, cfg.walkableHeight, cfg.walkableClimb, *hf, *chf)) {
            cleanup();
            return {};
        }
        for (const auto& [obstacleId, o] : m.obstacles) {
            const float margin = 2.0f * d.cellHeight;   // reach the floor spans under the shape
            if (o.shape == 1) {
                const float pos[3] = {o.center[0], o.center[1] - o.size[1] - margin, o.center[2]};
                rcMarkCylinderArea(&ctx, pos, o.size[0], 2.0f * o.size[1] + margin, RC_NULL_AREA, *chf);
            } else {
                const float c = std::cos(o.yaw), s = std::sin(o.yaw);
                float poly[12];
                const float cx[4] = {-1, 1, 1, -1}, cz[4] = {-1, -1, 1, 1};
                for (int k = 0; k < 4; ++k) {
                    const float lx = cx[k] * o.size[0], lz = cz[k] * o.size[2];
                    poly[k * 3 + 0] = o.center[0] + c * lx + s * lz;
                    poly[k * 3 + 1] = o.center[1];
                    poly[k * 3 + 2] = o.center[2] - s * lx + c * lz;
                }
                rcMarkConvexPolyArea(&ctx, poly, 4, o.center[1] - o.size[1] - margin, o.center[1] + o.size[1], RC_NULL_AREA, *chf);
            }
        }
        if (!rcErodeWalkableArea(&ctx, cfg.walkableRadius, *chf) || !rcBuildDistanceField(&ctx, *chf) || !rcBuildRegions(&ctx, *chf, cfg.borderSize, cfg.minRegionArea, cfg.mergeRegionArea)) {
            cleanup();
            return {};
        }
        cset = rcAllocContourSet();
        pmesh = rcAllocPolyMesh();
        dmesh = rcAllocPolyMeshDetail();
        if (!cset || !pmesh || !dmesh || !rcBuildContours(&ctx, *chf, cfg.maxSimplificationError, cfg.maxEdgeLen, *cset) || cset->nconts == 0 ||
            !rcBuildPolyMesh(&ctx, *cset, cfg.maxVertsPerPoly, *pmesh) || pmesh->npolys == 0 ||
            !rcBuildPolyMeshDetail(&ctx, *pmesh, *chf, cfg.detailSampleDist, cfg.detailSampleMaxError, *dmesh)) {
            cleanup();
            return {};
        }
        for (int i = 0; i < pmesh->npolys; ++i) {
            if (pmesh->areas[i] == RC_WALKABLE_AREA) pmesh->areas[i] = kAreaGround;
            pmesh->flags[i] = kFlagWalk;
        }

        // Off-mesh links that start inside this tile.
        std::vector<float> conVerts, conRad;
        std::vector<unsigned char> conDir, conArea;
        std::vector<unsigned short> conFlags;
        std::vector<unsigned int> conId;
        for (size_t i = 0; i + 6 < d.offMeshLinks.size(); i += 7) {
            const float* l = &d.offMeshLinks[i];
            const int ltx = static_cast<int>(std::floor((l[0] - m.bmin[0]) / tw)), lty = static_cast<int>(std::floor((l[2] - m.bmin[2]) / tw));
            if (ltx != tx || lty != ty) continue;
            conVerts.insert(conVerts.end(), l, l + 6);
            conRad.push_back(l[6]);
            conDir.push_back(1);
            conArea.push_back(kAreaLink);
            conFlags.push_back(kFlagWalk);
            conId.push_back(static_cast<unsigned int>(i / 7));
        }

        dtNavMeshCreateParams p{};
        p.verts = pmesh->verts;
        p.vertCount = pmesh->nverts;
        p.polys = pmesh->polys;
        p.polyAreas = pmesh->areas;
        p.polyFlags = pmesh->flags;
        p.polyCount = pmesh->npolys;
        p.nvp = pmesh->nvp;
        p.detailMeshes = dmesh->meshes;
        p.detailVerts = dmesh->verts;
        p.detailVertsCount = dmesh->nverts;
        p.detailTris = dmesh->tris;
        p.detailTriCount = dmesh->ntris;
        p.offMeshConVerts = conVerts.data();
        p.offMeshConRad = conRad.data();
        p.offMeshConDir = conDir.data();
        p.offMeshConAreas = conArea.data();
        p.offMeshConFlags = conFlags.data();
        p.offMeshConUserID = conId.data();
        p.offMeshConCount = static_cast<int>(conRad.size());
        p.walkableHeight = d.agentHeight;
        p.walkableRadius = d.agentRadius;
        p.walkableClimb = d.agentMaxClimb;
        p.tileX = tx;
        p.tileY = ty;
        p.tileLayer = 0;
        rcVcopy(p.bmin, pmesh->bmin);
        rcVcopy(p.bmax, pmesh->bmax);
        p.cs = cfg.cs;
        p.ch = cfg.ch;
        p.buildBvTree = true;
        if (!dtCreateNavMeshData(&p, &out.data, &out.size)) out = {};
        cleanup();
        return out;
    }

    /// Replaces tile (tx, ty) with `data` (which may be null: the tile becomes empty).
    static bool installTile(Mesh& m, int tx, int ty, TileData data) {
        if (dtTileRef old = m.mesh->getTileRefAt(tx, ty, 0)) m.mesh->removeTile(old, nullptr, nullptr);
        if (!data.data) return false;
        if (dtStatusFailed(m.mesh->addTile(data.data, data.size, DT_TILE_FREE_DATA, 0, nullptr))) {
            dtFree(data.data);
            return false;
        }
        return true;
    }

    /// Re-bakes the tiles whose box (grown by the bake border) overlaps the xz box; returns how many.
    static uint32_t rebakeBox(Mesh& m, float minX, float minZ, float maxX, float maxZ) {
        const float tw = m.tileWorld;
        const float grow = (std::ceil(m.desc.agentRadius / m.desc.cellSize) + 3.0f) * m.desc.cellSize;
        const int x0 = std::clamp(static_cast<int>(std::floor((minX - grow - m.bmin[0]) / tw)), 0, m.tilesX - 1);
        const int x1 = std::clamp(static_cast<int>(std::floor((maxX + grow - m.bmin[0]) / tw)), 0, m.tilesX - 1);
        const int y0 = std::clamp(static_cast<int>(std::floor((minZ - grow - m.bmin[2]) / tw)), 0, m.tilesY - 1);
        const int y1 = std::clamp(static_cast<int>(std::floor((maxZ + grow - m.bmin[2]) / tw)), 0, m.tilesY - 1);
        uint32_t baked = 0;
        for (int ty = y0; ty <= y1; ++ty) {
            for (int tx = x0; tx <= x1; ++tx) {
                installTile(m, tx, ty, bakeTile(m, tx, ty));
                ++baked;
            }
        }
        return baked;
    }

    static void obstacleBox(const Mesh::Obstacle& o, float& minX, float& minZ, float& maxX, float& maxZ) {
        const float r = o.shape == 1 ? o.size[0] : std::sqrt(o.size[0] * o.size[0] + o.size[2] * o.size[2]);   // bounding circle of the (rotated) box
        minX = o.center[0] - r;
        maxX = o.center[0] + r;
        minZ = o.center[2] - r;
        maxZ = o.center[2] + r;
    }

    uint32_t countPolys(const Mesh& m) const {
        uint32_t n = 0;
        for (int i = 0; i < m.mesh->getMaxTiles(); ++i) {
            const dtMeshTile* t = static_cast<const dtNavMesh*>(m.mesh)->getTile(i);
            if (t && t->header) n += static_cast<uint32_t>(t->header->polyCount);
        }
        return n;
    }

    Mesh* mesh(uint32_t id) const {
        auto it = meshes.find(id);
        return it == meshes.end() ? nullptr : it->second.get();
    }
    Crowd* crowd(uint32_t id) const {
        auto it = crowds.find(id);
        return it == crowds.end() ? nullptr : it->second.get();
    }
};

namespace {
Error noMesh(uint32_t id) { return makeError(err::HANDLE_1, std::format("navigation mesh {} was destroyed or never existed", id)); }
Error noCrowd(uint32_t id) { return makeError(err::HANDLE_1, std::format("crowd {} was destroyed or never existed", id)); }

float g_rand[3] = {0, 0, 0};
int g_randIndex = 0;
float nextRand() { return g_rand[g_randIndex++ % 3]; }

float clamp01(float v) { return std::clamp(v, 0.0f, 0.99999f); }
}  // namespace

Nav::Nav() : impl_(std::make_unique<Impl>()) {}
Nav::~Nav() {
    impl_->crowds.clear();   // crowds point into the navmeshes
    impl_->meshes.clear();
}

Result<NavBuildResult> Nav::build(const NavBuildDesc& desc) {
    const uint64_t t0 = nowNs();
    if (desc.vertices.size() < 9 || desc.vertices.size() % 3 != 0 || desc.indices.size() < 3 || desc.indices.size() % 3 != 0) {
        return makeError(err::NAV_1, "NavBuildDesc needs vertices (x y z per vertex) and indices (3 per triangle) with at least one triangle");
    }
    const uint32_t vertexCount = static_cast<uint32_t>(desc.vertices.size() / 3);
    for (uint32_t i : desc.indices) {
        if (i >= vertexCount) return makeError(err::NAV_1, std::format("NavBuildDesc.indices refers to vertex {} but there are only {} vertices", i, vertexCount));
    }
    if (!(desc.cellSize >= 0.02f) || !(desc.cellHeight >= 0.02f) || !(desc.agentRadius >= 0.0f) || !(desc.agentHeight > 0.0f) || desc.tileSize < 16 || desc.tileSize > 512) {
        return makeError(err::NAV_1, "NavBuildDesc: cellSize and cellHeight must be at least 0.02 m, agentHeight positive, tileSize 16..512 voxels");
    }
    auto m = std::make_unique<Impl::Mesh>();
    m->desc = desc;
    float bmin[3], bmax[3];
    rcCalcBounds(desc.vertices.data(), static_cast<int>(vertexCount), bmin, bmax);
    bmin[1] -= 0.5f;
    bmax[1] += 0.5f + desc.agentHeight;
    std::copy(bmin, bmin + 3, m->bmin.begin());
    std::copy(bmax, bmax + 3, m->bmax.begin());
    rcCalcGridSize(bmin, bmax, desc.cellSize, &m->gridW, &m->gridH);
    m->tileWorld = static_cast<float>(desc.tileSize) * desc.cellSize;
    m->tilesX = (m->gridW + static_cast<int>(desc.tileSize) - 1) / static_cast<int>(desc.tileSize);
    m->tilesY = (m->gridH + static_cast<int>(desc.tileSize) - 1) / static_cast<int>(desc.tileSize);
    const int tileTotal = m->tilesX * m->tilesY;
    if (tileTotal > (1 << 16)) return makeError(err::NAV_1, std::format("the navmesh would need {} tiles: raise cellSize or tileSize", tileTotal));

    int tileBits = 0;
    while ((1 << tileBits) < tileTotal) ++tileBits;
    tileBits = std::min(tileBits, 14);
    const int polyBits = 22 - tileBits;
    dtNavMeshParams params{};
    rcVcopy(params.orig, bmin);
    params.tileWidth = m->tileWorld;
    params.tileHeight = m->tileWorld;
    params.maxTiles = 1 << tileBits;
    params.maxPolys = 1 << polyBits;
    m->mesh = dtAllocNavMesh();
    if (!m->mesh || dtStatusFailed(m->mesh->init(&params))) return makeError(err::NAV_1, "dtNavMesh::init failed");
    m->query = dtAllocNavMeshQuery();
    if (!m->query || dtStatusFailed(m->query->init(m->mesh, 4096))) return makeError(err::NAV_1, "dtNavMeshQuery::init failed");

    // Bake the tiles on all cores; only adding them to the mesh is serial.
    std::vector<TileData> tiles(static_cast<size_t>(tileTotal));
    std::atomic<int> next{0};
    const unsigned workers = std::min<unsigned>(std::max(1u, std::thread::hardware_concurrency()), static_cast<unsigned>(tileTotal));
    std::vector<std::thread> pool;
    for (unsigned w = 0; w < workers; ++w) {
        pool.emplace_back([&] {
            for (int i = next++; i < tileTotal; i = next++) tiles[static_cast<size_t>(i)] = Impl::bakeTile(*m, i % m->tilesX, i / m->tilesX);
        });
    }
    for (auto& t : pool) t.join();
    NavBuildResult r;
    for (int i = 0; i < tileTotal; ++i) {
        if (Impl::installTile(*m, i % m->tilesX, i / m->tilesX, tiles[static_cast<size_t>(i)])) ++r.tiles;   // serial, in tile order: deterministic refs
    }
    if (r.tiles == 0) return makeError(err::NAV_1, "no walkable area was found: check the triangle winding (counter-clockwise from above), the agent size and the slope limit");
    r.polygons = impl_->countPolys(*m);
    r.id = impl_->nextMesh++;
    impl_->meshes[r.id] = std::move(m);
    r.bakeMs = static_cast<double>(nowNs() - t0) / 1.0e6;
    return r;
}

Result<void> Nav::destroy(uint32_t id) {
    if (!impl_->mesh(id)) return noMesh(id);
    for (auto it = impl_->crowds.begin(); it != impl_->crowds.end();) it = it->second->navId == id ? impl_->crowds.erase(it) : std::next(it);
    impl_->meshes.erase(id);
    return {};
}

Result<uint32_t> Nav::rebuild(uint32_t id, const std::vector<float>& vertices, const std::vector<uint32_t>& indices, const std::array<float, 3>& bmin, const std::array<float, 3>& bmax) {
    Impl::Mesh* m = impl_->mesh(id);
    if (!m) return noMesh(id);
    if (vertices.size() % 3 != 0 || indices.size() % 3 != 0) return makeError(err::NAV_1, "rebuild: vertices and indices must come in groups of 3");
    const uint32_t vertexCount = static_cast<uint32_t>(vertices.size() / 3);
    for (uint32_t i : indices) {
        if (i >= vertexCount) return makeError(err::NAV_1, std::format("rebuild: indices refers to vertex {} but there are only {} vertices", i, vertexCount));
    }
    m->desc.vertices = vertices;
    m->desc.indices = indices;
    const float tw = m->tileWorld;
    const int x0 = std::clamp(static_cast<int>(std::floor((bmin[0] - m->bmin[0]) / tw)), 0, m->tilesX - 1);
    const int x1 = std::clamp(static_cast<int>(std::floor((bmax[0] - m->bmin[0]) / tw)), 0, m->tilesX - 1);
    const int y0 = std::clamp(static_cast<int>(std::floor((bmin[2] - m->bmin[2]) / tw)), 0, m->tilesY - 1);
    const int y1 = std::clamp(static_cast<int>(std::floor((bmax[2] - m->bmin[2]) / tw)), 0, m->tilesY - 1);
    // A tile also sees triangles up to the agent radius (plus a border) outside its box, so neighbours must be baked too.
    const int pad = 1;
    uint32_t baked = 0;
    for (int ty = std::max(0, y0 - pad); ty <= std::min(m->tilesY - 1, y1 + pad); ++ty) {
        for (int tx = std::max(0, x0 - pad); tx <= std::min(m->tilesX - 1, x1 + pad); ++tx) {
            Impl::installTile(*m, tx, ty, Impl::bakeTile(*m, tx, ty));
            ++baked;
        }
    }
    return baked;
}

Result<uint32_t> Nav::addObstacle(uint32_t id, uint32_t shape, const std::array<float, 3>& center, const std::array<float, 3>& size, float yaw) {
    Impl::Mesh* m = impl_->mesh(id);
    if (!m) return noMesh(id);
    if (shape > 1 || !(size[0] > 0.0f) || !(size[1] > 0.0f) || (shape == 0 && !(size[2] > 0.0f))) {
        return makeError(err::NAV_1, "addObstacle: shape is box or cylinder; sizes (half extents, or radius and half height) must be positive");
    }
    const uint32_t obstacle = m->nextObstacle++;
    const Impl::Mesh::Obstacle o{shape, center, size, yaw};
    m->obstacles[obstacle] = o;
    float x0, z0, x1, z1;
    Impl::obstacleBox(o, x0, z0, x1, z1);
    Impl::rebakeBox(*m, x0, z0, x1, z1);
    return obstacle;
}

Result<void> Nav::removeObstacle(uint32_t id, uint32_t obstacle) {
    Impl::Mesh* m = impl_->mesh(id);
    if (!m) return noMesh(id);
    auto it = m->obstacles.find(obstacle);
    if (it == m->obstacles.end()) return makeError(err::HANDLE_1, std::format("obstacle {} was removed or never existed", obstacle));
    float x0, z0, x1, z1;
    Impl::obstacleBox(it->second, x0, z0, x1, z1);
    m->obstacles.erase(it);
    Impl::rebakeBox(*m, x0, z0, x1, z1);
    return {};
}

namespace {
struct Snap {
    dtPolyRef ref = 0;
    float pt[3] = {0, 0, 0};
};
bool snap(const dtNavMeshQuery* q, const std::array<float, 3>& p, const std::array<float, 3>& extents, const dtQueryFilter& f, Snap& out) {
    dtPolyRef ref = 0;
    float nearest[3];
    if (dtStatusFailed(q->findNearestPoly(p.data(), extents.data(), &f, &ref, nearest)) || !ref) return false;
    out.ref = ref;
    rcVcopy(out.pt, nearest);
    return true;
}
dtQueryFilter makeFilter() {
    dtQueryFilter f;
    f.setIncludeFlags(kFlagWalk);
    f.setExcludeFlags(0);
    return f;
}
}  // namespace

Result<NavPath> Nav::findPath(uint32_t id, const std::array<float, 3>& start, const std::array<float, 3>& end, const std::array<float, 3>& extents) const {
    Impl::Mesh* m = impl_->mesh(id);
    if (!m) return noMesh(id);
    const dtQueryFilter filter = makeFilter();
    NavPath out;
    Snap s, e;
    if (!snap(m->query, start, extents, filter, s) || !snap(m->query, end, extents, filter, e)) return out;
    dtPolyRef path[kMaxPath];
    int pathCount = 0;
    if (dtStatusFailed(m->query->findPath(s.ref, e.ref, s.pt, e.pt, &filter, path, &pathCount, kMaxPath)) || pathCount == 0) return out;
    float target[3];
    rcVcopy(target, e.pt);
    if (path[pathCount - 1] != e.ref) {
        out.partial = true;
        m->query->closestPointOnPoly(path[pathCount - 1], e.pt, target, nullptr);
    }
    float straight[kMaxPath * 3];
    unsigned char flags[kMaxPath];
    dtPolyRef refs[kMaxPath];
    int count = 0;
    if (dtStatusFailed(m->query->findStraightPath(s.pt, target, path, pathCount, straight, flags, refs, &count, kMaxPath)) || count == 0) return out;
    out.found = true;
    out.points.assign(straight, straight + count * 3);
    for (int i = 1; i < count; ++i) out.length += dtVdist(&straight[(i - 1) * 3], &straight[i * 3]);
    return out;
}

Result<NavPoint> Nav::nearestPoint(uint32_t id, const std::array<float, 3>& point, const std::array<float, 3>& extents) const {
    Impl::Mesh* m = impl_->mesh(id);
    if (!m) return noMesh(id);
    const dtQueryFilter filter = makeFilter();
    NavPoint out;
    Snap s;
    if (snap(m->query, point, extents, filter, s)) {
        out.found = true;
        out.point = {s.pt[0], s.pt[1], s.pt[2]};
    }
    return out;
}

Result<NavRaycast> Nav::raycast(uint32_t id, const std::array<float, 3>& start, const std::array<float, 3>& end, const std::array<float, 3>& extents) const {
    Impl::Mesh* m = impl_->mesh(id);
    if (!m) return noMesh(id);
    const dtQueryFilter filter = makeFilter();
    NavRaycast out;
    out.point = end;
    Snap s;
    if (!snap(m->query, start, extents, filter, s)) return out;
    float t = 0.0f, normal[3];
    dtPolyRef path[kMaxPath];
    int pathCount = 0;
    if (dtStatusFailed(m->query->raycast(s.ref, s.pt, end.data(), &filter, &t, normal, path, &pathCount, kMaxPath))) return out;
    if (t < FLT_MAX) {
        out.hit = true;
        for (int i = 0; i < 3; ++i) out.point[static_cast<size_t>(i)] = s.pt[i] + (end[static_cast<size_t>(i)] - s.pt[i]) * t;
    }
    return out;
}

Result<NavPoint> Nav::randomPoint(uint32_t id, float r0, float r1, float r2) const {
    Impl::Mesh* m = impl_->mesh(id);
    if (!m) return noMesh(id);
    const dtQueryFilter filter = makeFilter();
    g_rand[0] = clamp01(r0);
    g_rand[1] = clamp01(r1);
    g_rand[2] = clamp01(r2);
    g_randIndex = 0;
    NavPoint out;
    dtPolyRef ref = 0;
    float pt[3];
    if (dtStatusSucceed(m->query->findRandomPoint(&filter, nextRand, &ref, pt))) {
        out.found = true;
        out.point = {pt[0], pt[1], pt[2]};
    }
    return out;
}

Result<NavDebugLines> Nav::debugLines(uint32_t id) const {
    Impl::Mesh* m = impl_->mesh(id);
    if (!m) return noMesh(id);
    NavDebugLines out;
    auto line = [&](const float* a, const float* b, uint32_t color) {
        out.positions.insert(out.positions.end(), {a[0], a[1] + 0.05f, a[2], b[0], b[1] + 0.05f, b[2]});
        out.colors.push_back(color);
    };
    const dtNavMesh* nm = m->mesh;
    for (int ti = 0; ti < nm->getMaxTiles(); ++ti) {
        const dtMeshTile* tile = nm->getTile(ti);
        if (!tile || !tile->header) continue;
        for (int pi = 0; pi < tile->header->polyCount; ++pi) {
            const dtPoly& p = tile->polys[pi];
            if (p.getType() == DT_POLYTYPE_OFFMESH_CONNECTION) {
                const dtOffMeshConnection* con = &tile->offMeshCons[pi - tile->header->offMeshBase];
                line(&con->pos[0], &con->pos[3], 0xFFFF00FF);
                continue;
            }
            for (int j = 0; j < p.vertCount; ++j) {
                const float* a = &tile->verts[p.verts[j] * 3];
                const float* b = &tile->verts[p.verts[(j + 1) % p.vertCount] * 3];
                const bool border = p.neis[j] == 0;   // outer boundary of the walkable area
                line(a, b, border ? 0xFF2090FF : 0xFF808040);
            }
        }
    }
    return out;
}

Result<uint32_t> Nav::createCrowd(uint32_t navId, uint32_t maxAgents, float maxAgentRadius) {
    Impl::Mesh* m = impl_->mesh(navId);
    if (!m) return noMesh(navId);
    if (maxAgents == 0 || maxAgents > 4096 || !(maxAgentRadius > 0.0f)) return makeError(err::NAV_1, "createCrowd: maxAgents must be 1..4096 and maxAgentRadius positive (metres)");
    auto c = std::make_unique<Impl::Crowd>();
    c->navId = navId;
    c->crowd = dtAllocCrowd();
    if (!c->crowd || !c->crowd->init(static_cast<int>(maxAgents), maxAgentRadius, m->mesh)) return makeError(err::NAV_1, "dtCrowd::init failed");
    const uint32_t id = impl_->nextCrowd++;
    impl_->crowds[id] = std::move(c);
    return id;
}

Result<void> Nav::destroyCrowd(uint32_t crowd) {
    if (!impl_->crowd(crowd)) return noCrowd(crowd);
    impl_->crowds.erase(crowd);
    return {};
}

Result<uint32_t> Nav::addAgent(uint32_t crowdId, const CrowdAgentDesc& desc) {
    Impl::Crowd* c = impl_->crowd(crowdId);
    if (!c) return noCrowd(crowdId);
    dtCrowdAgentParams p{};
    p.radius = desc.radius;
    p.height = desc.height;
    p.maxAcceleration = desc.maxAcceleration;
    p.maxSpeed = desc.maxSpeed;
    p.collisionQueryRange = desc.radius * 12.0f;
    p.pathOptimizationRange = desc.radius * 30.0f;
    p.separationWeight = desc.separationWeight;
    p.updateFlags = DT_CROWD_ANTICIPATE_TURNS | DT_CROWD_OPTIMIZE_VIS | DT_CROWD_OPTIMIZE_TOPO | DT_CROWD_OBSTACLE_AVOIDANCE | DT_CROWD_SEPARATION;
    p.obstacleAvoidanceType = 0;
    const int idx = c->crowd->addAgent(desc.position.data(), &p);
    if (idx < 0) return makeError(err::NAV_1, "the crowd is full: raise maxAgents");
    return static_cast<uint32_t>(idx);
}

Result<void> Nav::removeAgent(uint32_t crowdId, uint32_t agent) {
    Impl::Crowd* c = impl_->crowd(crowdId);
    if (!c) return noCrowd(crowdId);
    c->crowd->removeAgent(static_cast<int>(agent));
    c->targets.erase(static_cast<int>(agent));
    return {};
}

Result<void> Nav::setAgentTarget(uint32_t crowdId, uint32_t agent, const std::array<float, 3>& target) {
    Impl::Crowd* c = impl_->crowd(crowdId);
    if (!c) return noCrowd(crowdId);
    Impl::Mesh* m = impl_->mesh(c->navId);
    if (!m) return noMesh(c->navId);
    const dtQueryFilter* filter = c->crowd->getFilter(0);
    float ext[3] = {2.0f, 4.0f, 2.0f};
    dtPolyRef ref = 0;
    float nearest[3];
    m->query->findNearestPoly(target.data(), ext, filter, &ref, nearest);
    if (!ref) return makeError(err::NAV_1, "setAgentTarget: the target is more than 2 m from the navigation mesh");
    if (!c->crowd->requestMoveTarget(static_cast<int>(agent), ref, nearest)) return makeError(err::NAV_1, std::format("setAgentTarget: agent {} does not exist", agent));
    c->targets[static_cast<int>(agent)] = {nearest[0], nearest[1], nearest[2]};
    return {};
}

Result<void> Nav::setAgentVelocity(uint32_t crowdId, uint32_t agent, const std::array<float, 3>& velocity) {
    Impl::Crowd* c = impl_->crowd(crowdId);
    if (!c) return noCrowd(crowdId);
    if (!c->crowd->requestMoveVelocity(static_cast<int>(agent), velocity.data())) return makeError(err::NAV_1, std::format("setAgentVelocity: agent {} does not exist", agent));
    c->targets.erase(static_cast<int>(agent));
    return {};
}

Result<void> Nav::stopAgent(uint32_t crowdId, uint32_t agent) {
    Impl::Crowd* c = impl_->crowd(crowdId);
    if (!c) return noCrowd(crowdId);
    c->crowd->resetMoveTarget(static_cast<int>(agent));
    c->targets.erase(static_cast<int>(agent));
    return {};
}

Result<void> Nav::updateCrowd(uint32_t crowdId, float dt) {
    Impl::Crowd* c = impl_->crowd(crowdId);
    if (!c) return noCrowd(crowdId);
    c->crowd->update(dt, nullptr);
    return {};
}

Result<CrowdAgentState> Nav::agentState(uint32_t crowdId, uint32_t agent) const {
    Impl::Crowd* c = impl_->crowd(crowdId);
    if (!c) return noCrowd(crowdId);
    CrowdAgentState s;
    const dtCrowdAgent* a = c->crowd->getAgent(static_cast<int>(agent));
    if (!a || !a->active) return s;
    s.active = true;
    s.position = {a->npos[0], a->npos[1], a->npos[2]};
    s.velocity = {a->vel[0], a->vel[1], a->vel[2]};
    s.state = a->state == DT_CROWDAGENT_STATE_WALKING ? "walking" : a->state == DT_CROWDAGENT_STATE_OFFMESH ? "offmesh" : "invalid";
    switch (a->targetState) {
        case DT_CROWDAGENT_TARGET_NONE: s.target = "none"; break;
        case DT_CROWDAGENT_TARGET_FAILED: s.target = "failed"; break;
        case DT_CROWDAGENT_TARGET_VALID: {
            s.target = "moving";
            auto it = c->targets.find(static_cast<int>(agent));
            if (it != c->targets.end() && dtVdist2D(a->npos, it->second.data()) < std::max(0.5f, a->params.radius * 1.2f) && dtVlen(a->vel) < 0.3f) s.target = "arrived";
            break;
        }
        case DT_CROWDAGENT_TARGET_VELOCITY: s.target = "velocity"; break;
        default: s.target = "waiting"; break;
    }
    return s;
}

Result<uint32_t> Nav::readAgents(uint32_t crowdId, uint8_t* out, size_t capacityBytes) const {
    Impl::Crowd* c = impl_->crowd(crowdId);
    if (!c) return noCrowd(crowdId);
    uint32_t count = 0;
    const size_t capacity = capacityBytes / 32;
    for (int i = 0; i < c->crowd->getAgentCount(); ++i) {
        const dtCrowdAgent* a = c->crowd->getAgent(i);
        if (!a || !a->active) continue;
        if (out && count < capacity) {
            uint8_t* o = out + static_cast<size_t>(count) * 32;
            const uint32_t id = static_cast<uint32_t>(i);
            const uint32_t flags = 1u | (a->targetState == DT_CROWDAGENT_TARGET_VALID ? 2u : 0u);
            std::memcpy(o, &id, 4);
            std::memcpy(o + 4, a->npos, 12);
            std::memcpy(o + 16, a->vel, 12);
            std::memcpy(o + 28, &flags, 4);
        }
        ++count;
    }
    return count;
}

Result<std::string> Nav::crowdHash(uint32_t crowdId) const {
    Impl::Crowd* c = impl_->crowd(crowdId);
    if (!c) return noCrowd(crowdId);
    uint64_t h = 1469598103934665603ull;
    auto mix = [&h](const void* data, size_t n) {
        const auto* p = static_cast<const uint8_t*>(data);
        for (size_t i = 0; i < n; ++i) {
            h ^= p[i];
            h *= 1099511628211ull;
        }
    };
    for (int i = 0; i < c->crowd->getAgentCount(); ++i) {
        const dtCrowdAgent* a = c->crowd->getAgent(i);
        if (!a || !a->active) continue;
        mix(&i, sizeof(i));
        mix(a->npos, 12);
        mix(a->vel, 12);
    }
    return std::format("{:016x}", h);
}

}  // namespace nova::nav
