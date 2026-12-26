// Implementations of the native navigation API declared in api/nav_api.h.

#include "../api/nav_api.h"

#include "host_internal.h"

namespace nova::script::api {
namespace {
nav::Nav& nav() {
    static nav::Nav instance;
    return instance;
}
}  // namespace

Result<nav::NavBuildResult> navBuild(const nav::NavBuildDesc& desc) { return nav().build(desc); }
Result<void> navDestroy(uint32_t id) { return nav().destroy(id); }
Result<uint32_t> navRebuild(uint32_t id, const std::vector<float>& vertices, const std::vector<uint32_t>& indices, const std::array<float, 3>& boundsMin, const std::array<float, 3>& boundsMax) {
    return nav().rebuild(id, vertices, indices, boundsMin, boundsMax);
}
Result<uint32_t> navAddObstacle(uint32_t id, uint32_t shape, const std::array<float, 3>& center, const std::array<float, 3>& size, double yaw) {
    return nav().addObstacle(id, shape, center, size, static_cast<float>(yaw));
}
Result<void> navRemoveObstacle(uint32_t id, uint32_t obstacle) { return nav().removeObstacle(id, obstacle); }
Result<nav::NavPath> navFindPath(uint32_t id, const std::array<float, 3>& start, const std::array<float, 3>& end, const std::array<float, 3>& extents) { return nav().findPath(id, start, end, extents); }
Result<nav::NavPoint> navNearestPoint(uint32_t id, const std::array<float, 3>& point, const std::array<float, 3>& extents) { return nav().nearestPoint(id, point, extents); }
Result<nav::NavRaycast> navRaycast(uint32_t id, const std::array<float, 3>& start, const std::array<float, 3>& end, const std::array<float, 3>& extents) { return nav().raycast(id, start, end, extents); }
Result<nav::NavPoint> navRandomPoint(uint32_t id, double r0, double r1, double r2) { return nav().randomPoint(id, static_cast<float>(r0), static_cast<float>(r1), static_cast<float>(r2)); }
Result<nav::NavDebugLines> navDebugLines(uint32_t id) { return nav().debugLines(id); }
Result<uint32_t> navCrowdCreate(uint32_t navId, uint32_t maxAgents, double maxAgentRadius) { return nav().createCrowd(navId, maxAgents, static_cast<float>(maxAgentRadius)); }
Result<void> navCrowdDestroy(uint32_t crowd) { return nav().destroyCrowd(crowd); }
Result<uint32_t> navCrowdAddAgent(uint32_t crowd, const nav::CrowdAgentDesc& desc) { return nav().addAgent(crowd, desc); }
Result<void> navCrowdRemoveAgent(uint32_t crowd, uint32_t agent) { return nav().removeAgent(crowd, agent); }
Result<void> navCrowdSetTarget(uint32_t crowd, uint32_t agent, const std::array<float, 3>& target) { return nav().setAgentTarget(crowd, agent, target); }
Result<void> navCrowdSetVelocity(uint32_t crowd, uint32_t agent, const std::array<float, 3>& velocity) { return nav().setAgentVelocity(crowd, agent, velocity); }
Result<void> navCrowdStop(uint32_t crowd, uint32_t agent) { return nav().stopAgent(crowd, agent); }
Result<void> navCrowdUpdate(uint32_t crowd, double dt) { return nav().updateCrowd(crowd, static_cast<float>(dt)); }
Result<nav::CrowdAgentState> navCrowdAgent(uint32_t crowd, uint32_t agent) { return nav().agentState(crowd, agent); }
Result<uint32_t> navCrowdReadAgents(uint32_t crowd, std::span<uint8_t> out) { return nav().readAgents(crowd, out.data(), out.size()); }
Result<std::string> navCrowdHash(uint32_t crowd) { return nav().crowdHash(crowd); }

}  // namespace nova::script::api
