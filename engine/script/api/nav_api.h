#pragma once

// Native navigation API as seen by scripts (see gpu_api.h for the annotation rules). Types are in nova/nav/nav.h.

#include <array>
#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"
#include "nova/nav/nav.h"

namespace nova::script::api {

// @fn
/// Bakes a navigation mesh from triangles (metres, world space). Takes from milliseconds to seconds depending on the area and cell size.
Result<nav::NavBuildResult> navBuild(const nav::NavBuildDesc& desc);

// @fn
/// Destroys a navigation mesh and the crowds that use it.
Result<void> navDestroy(uint32_t id);

// @fn
/// Replaces the geometry and re-bakes the tiles that overlap the box (min and max corner, metres); returns the number of tiles baked.
Result<uint32_t> navRebuild(uint32_t id, const std::vector<float>& vertices, const std::vector<uint32_t>& indices, const std::array<float, 3>& boundsMin, const std::array<float, 3>& boundsMax);

// @fn
/// Carves a dynamic obstacle (shape 0 = box: `size` is the half extents, `yaw` radians; 1 = cylinder: `size` is radius, half height) out of the mesh and re-bakes the tiles it touches; returns the obstacle id.
Result<uint32_t> navAddObstacle(uint32_t id, uint32_t shape, const std::array<float, 3>& center, const std::array<float, 3>& size, double yaw);

// @fn
/// Removes an obstacle and re-bakes the tiles it touched.
Result<void> navRemoveObstacle(uint32_t id, uint32_t obstacle);

// @fn
/// Shortest path between two points; each end is snapped to the mesh within `extents` (half size of the search box, metres).
Result<nav::NavPath> navFindPath(uint32_t id, const std::array<float, 3>& start, const std::array<float, 3>& end, const std::array<float, 3>& extents);

// @fn
/// The closest point on the mesh within `extents` of `point`.
Result<nav::NavPoint> navNearestPoint(uint32_t id, const std::array<float, 3>& point, const std::array<float, 3>& extents);

// @fn
/// Walks a straight line over the mesh and reports where it leaves the walkable area.
Result<nav::NavRaycast> navRaycast(uint32_t id, const std::array<float, 3>& start, const std::array<float, 3>& end, const std::array<float, 3>& extents);

// @fn
/// A random point on the mesh; r0, r1 and r2 are numbers in [0, 1) from the caller's seeded generator.
Result<nav::NavPoint> navRandomPoint(uint32_t id, double r0, double r1, double r2);

// @fn
/// Outline of every polygon (and off-mesh link) as lines.
Result<nav::NavDebugLines> navDebugLines(uint32_t id);

// @fn
/// Creates a crowd that moves agents over a navigation mesh with local avoidance.
Result<uint32_t> navCrowdCreate(uint32_t navId, uint32_t maxAgents, double maxAgentRadius);

// @fn
/// Destroys a crowd.
Result<void> navCrowdDestroy(uint32_t crowd);

// @fn
/// Adds an agent and returns its index.
Result<uint32_t> navCrowdAddAgent(uint32_t crowd, const nav::CrowdAgentDesc& desc);

// @fn
/// Removes an agent.
Result<void> navCrowdRemoveAgent(uint32_t crowd, uint32_t agent);

// @fn
/// Sends an agent to a point (snapped to the mesh within 2 m).
Result<void> navCrowdSetTarget(uint32_t crowd, uint32_t agent, const std::array<float, 3>& target);

// @fn
/// Moves an agent with a velocity in m/s (knockback, pushes) until the next target or stop; the navigation mesh still bounds it.
Result<void> navCrowdSetVelocity(uint32_t crowd, uint32_t agent, const std::array<float, 3>& velocity);

// @fn
/// Stops an agent.
Result<void> navCrowdStop(uint32_t crowd, uint32_t agent);

// @fn
/// Advances all agents by `dt` seconds.
Result<void> navCrowdUpdate(uint32_t crowd, double dt);

// @fn
/// Position, velocity and movement state of one agent.
Result<nav::CrowdAgentState> navCrowdAgent(uint32_t crowd, uint32_t agent);

// @fn
/// Writes 32-byte records (u32 agent, f32 position xyz, f32 velocity xyz, u32 flags) of all active agents into `out`; returns the count.
Result<uint32_t> navCrowdReadAgents(uint32_t crowd, std::span<uint8_t> out);

// @fn
/// Hash of all agent positions and velocities, 16 hex digits.
Result<std::string> navCrowdHash(uint32_t crowd);

}  // namespace nova::script::api
