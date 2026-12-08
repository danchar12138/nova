#pragma once

// Navigation meshes and crowds on Recast / Detour (PLAN section 12.9, ADR 0009). Navmeshes are baked from triangle soups in
// world space (metres, +Y up), stored as tiles so that a region can be re-baked at run time, and queried for paths. Crowds
// (DetourCrowd) move many agents along those paths with local avoidance. Game thread only.
// Structs marked `// @struct` are the script-visible types (tools/bindgen).

#include <array>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::nav {

// @struct
struct NavBuildDesc {
    std::vector<float> vertices;            // x y z per vertex, metres, world space
    std::vector<uint32_t> indices;          // three vertex indices per triangle
    float agentRadius = 0.4f;               // metres
    float agentHeight = 1.8f;               // metres
    float agentMaxClimb = 0.4f;             // metres: highest step an agent walks up
    float agentMaxSlope = 45.0f;            // degrees
    float cellSize = 0.3f;                  // voxel size in the xz plane, metres (smaller = more exact and slower)
    float cellHeight = 0.2f;                // voxel size in y, metres
    uint32_t tileSize = 64;                 // tile edge in voxels (re-baking works per tile)
    std::vector<float> offMeshLinks;        // 7 floats per link: start xyz, end xyz, radius (jumps, ladders); links work both ways
};

// @struct
struct NavBuildResult {
    uint32_t id = 0;                        // navmesh handle
    uint32_t tiles = 0;                     // tiles that contain walkable area
    uint32_t polygons = 0;
    double bakeMs = 0.0;
};

// @struct
struct NavPath {
    bool found = false;                     // false: no connection (or the start or end is off the mesh)
    bool partial = false;                   // true: the path ends at the closest reachable point to the target
    std::vector<float> points;              // x y z per corner, from the start to the end, metres
    float length = 0.0f;                    // metres along the path
};

// @struct
struct NavPoint {
    bool found = false;
    std::array<float, 3> point = {0.0f, 0.0f, 0.0f};
};

// @struct
struct NavRaycast {
    bool hit = false;                       // true when the straight line leaves the walkable area
    std::array<float, 3> point = {0.0f, 0.0f, 0.0f};   // where the line stops (the end if nothing was hit)
};

// @struct
struct CrowdAgentDesc {
    std::array<float, 3> position = {0.0f, 0.0f, 0.0f};   // metres
    float radius = 0.4f;                    // metres
    float height = 1.8f;                    // metres
    float maxSpeed = 3.5f;                  // m/s
    float maxAcceleration = 8.0f;           // m/s^2
    float separationWeight = 2.0f;          // how strongly it keeps away from other agents
};

// @struct
struct CrowdAgentState {
    bool active = false;
    std::array<float, 3> position = {0.0f, 0.0f, 0.0f};
    std::array<float, 3> velocity = {0.0f, 0.0f, 0.0f};
    std::string state;                      // walking | offmesh | invalid
    std::string target;                     // none | moving | waiting | arrived | failed
};

// @struct
struct NavDebugLines {
    std::vector<float> positions;           // 6 floats per line: x0 y0 z0 x1 y1 z1, metres
    std::vector<uint32_t> colors;           // one 0xAABBGGRR per line
};

class Nav {
public:
    Nav();
    ~Nav();
    Nav(const Nav&) = delete;
    Nav& operator=(const Nav&) = delete;

    Result<NavBuildResult> build(const NavBuildDesc& desc);
    Result<void> destroy(uint32_t id);
    /// Replaces the geometry of navmesh `id` and re-bakes the tiles that overlap the box [bmin, bmax]. Returns the number of tiles baked.
    Result<uint32_t> rebuild(uint32_t id, const std::vector<float>& vertices, const std::vector<uint32_t>& indices, const std::array<float, 3>& bmin, const std::array<float, 3>& bmax);

    /// Carves an obstacle out of the mesh and re-bakes the tiles it touches. shape 0 = box (`size` = half extents x y z, `yaw` radians around y), 1 = cylinder
    /// (`size` = radius, half height, unused). `center` is the middle of the shape. Returns the obstacle id.
    Result<uint32_t> addObstacle(uint32_t id, uint32_t shape, const std::array<float, 3>& center, const std::array<float, 3>& size, float yaw);
    /// Removes an obstacle and re-bakes the tiles it touched.
    Result<void> removeObstacle(uint32_t id, uint32_t obstacle);

    Result<NavPath> findPath(uint32_t id, const std::array<float, 3>& start, const std::array<float, 3>& end, const std::array<float, 3>& extents) const;
    Result<NavPoint> nearestPoint(uint32_t id, const std::array<float, 3>& point, const std::array<float, 3>& extents) const;
    Result<NavRaycast> raycast(uint32_t id, const std::array<float, 3>& start, const std::array<float, 3>& end, const std::array<float, 3>& extents) const;
    /// A point on the mesh chosen with the three numbers r0..r2 in [0, 1) (so the caller's seeded generator decides).
    Result<NavPoint> randomPoint(uint32_t id, float r0, float r1, float r2) const;
    Result<NavDebugLines> debugLines(uint32_t id) const;

    Result<uint32_t> createCrowd(uint32_t navId, uint32_t maxAgents, float maxAgentRadius);
    Result<void> destroyCrowd(uint32_t crowd);
    Result<uint32_t> addAgent(uint32_t crowd, const CrowdAgentDesc& desc);
    Result<void> removeAgent(uint32_t crowd, uint32_t agent);
    Result<void> setAgentTarget(uint32_t crowd, uint32_t agent, const std::array<float, 3>& target);
    /// Moves the agent with this velocity (m/s) until the next target or stop; avoidance still applies, the navmesh bounds it.
    Result<void> setAgentVelocity(uint32_t crowd, uint32_t agent, const std::array<float, 3>& velocity);
    Result<void> stopAgent(uint32_t crowd, uint32_t agent);
    Result<void> updateCrowd(uint32_t crowd, float dt);
    Result<CrowdAgentState> agentState(uint32_t crowd, uint32_t agent) const;
    /// 32-byte records (u32 agent, f32 position xyz, f32 velocity xyz, u32 flags: bit0 active, bit1 moving) of all active agents; returns the count.
    Result<uint32_t> readAgents(uint32_t crowd, uint8_t* out, size_t capacityBytes) const;
    /// FNV-1a hash of all agent positions and velocities.
    Result<std::string> crowdHash(uint32_t crowd) const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::nav
