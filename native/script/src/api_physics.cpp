// Implementations of the native physics API declared in api/physics_api.h. Thin: validate, then forward to nova::physics::World.

#include "../api/physics_api.h"

#include <cstring>
#include <memory>

#include "host_internal.h"

namespace nova::script::api {
namespace {

std::unique_ptr<physics::World> g_world;

Error noWorld() { return makeError(err::PHYSICS_2, "there is no physics world: create one with new Physics() (nova/physics) or physicsCreate()"); }

#define NOVA_NEED_WORLD() \
    if (!g_world) return noWorld()

}  // namespace

Result<void> physicsCreate(const physics::WorldDesc& desc) {
    g_world.reset();
    auto w = physics::World::create(desc);
    if (!w) return w.error();
    g_world = std::move(w.value());
    return {};
}

void physicsDestroy() { g_world.reset(); }
bool physicsAlive() { return g_world != nullptr; }

Result<uint32_t> physicsCreateBody(const physics::BodyDesc& desc) {
    NOVA_NEED_WORLD();
    return g_world->createBody(desc);
}

Result<std::vector<uint32_t>> physicsCreateBodies(const physics::BodyDesc& desc, std::span<const uint8_t> transforms) {
    NOVA_NEED_WORLD();
    if (transforms.size() % 28 != 0) return makeError(err::PHYSICS_1, "physicsCreateBodies: transforms must hold 7 float32 per body (28 bytes each)");
    std::vector<float> copy(transforms.size() / 4);   // aligned copy of the script's bytes
    if (!transforms.empty()) std::memcpy(copy.data(), transforms.data(), transforms.size());
    return g_world->createBodies(desc, copy.data(), transforms.size() / 28);
}

Result<physics::MeshUpdate> physicsUpdateMesh(uint32_t id, const std::vector<float>& positions, int32_t first,
                                              bool move) {
    NOVA_NEED_WORLD();
    return g_world->updateMesh(id, positions, first, move);
}

Result<void> physicsRemoveBody(uint32_t id) {
    NOVA_NEED_WORLD();
    return g_world->removeBody(id);
}

bool physicsBodyValid(uint32_t id) { return g_world && g_world->valid(id); }

Result<void> physicsSetTransform(uint32_t id, const std::array<float, 3>& position, const std::array<float, 4>& rotation) {
    NOVA_NEED_WORLD();
    return g_world->setTransform(id, position, rotation);
}

Result<void> physicsMoveKinematic(uint32_t id, const std::array<float, 3>& position, const std::array<float, 4>& rotation, double dt) {
    NOVA_NEED_WORLD();
    return g_world->moveKinematic(id, position, rotation, static_cast<float>(dt));
}

Result<void> physicsSetVelocity(uint32_t id, const std::array<float, 3>& linear, const std::array<float, 3>& angular) {
    NOVA_NEED_WORLD();
    return g_world->setVelocity(id, linear, angular);
}

Result<void> physicsApplyImpulse(uint32_t id, const std::array<float, 3>& impulse, const std::vector<float>& point) {
    NOVA_NEED_WORLD();
    if (point.empty()) return g_world->applyImpulse(id, impulse, nullptr);
    if (point.size() != 3) return makeError(err::PHYSICS_1, "physicsApplyImpulse: point must be empty or 3 numbers");
    const std::array<float, 3> p = {point[0], point[1], point[2]};
    return g_world->applyImpulse(id, impulse, &p);
}

Result<void> physicsApplyForce(uint32_t id, const std::array<float, 3>& force) {
    NOVA_NEED_WORLD();
    return g_world->applyForce(id, force);
}

Result<physics::BodyState> physicsBodyState(uint32_t id) {
    NOVA_NEED_WORLD();
    return g_world->bodyState(id);
}

Result<void> physicsSetLayerCollision(uint32_t a, uint32_t b, bool collide) {
    NOVA_NEED_WORLD();
    return g_world->setLayerCollision(a, b, collide);
}

Result<void> physicsStep(double dt) {
    NOVA_NEED_WORLD();
    if (!(static_cast<float>(dt) > 0.0f) || dt > 0.1)
        return makeError(err::PHYSICS_1, "physicsStep: dt must be in (0, 0.1] seconds; use a fixed step of 1/60 s");
    return g_world->step(static_cast<float>(dt));
}

Result<uint32_t> physicsReadActive(std::span<uint8_t> out) {
    NOVA_NEED_WORLD();
    return static_cast<uint32_t>(g_world->readActive(out.data(), out.size()));
}

Result<std::vector<physics::ContactEvent>> physicsDrainEvents() {
    NOVA_NEED_WORLD();
    return g_world->drainEvents();
}

Result<physics::RayHit> physicsRaycast(const std::array<float, 3>& origin, const std::array<float, 3>& direction, double maxDistance, uint32_t layerMask, uint32_t ignoreBody) {
    NOVA_NEED_WORLD();
    return g_world->raycast(origin, direction, static_cast<float>(maxDistance), layerMask, ignoreBody);
}

Result<std::vector<physics::RayHit>> physicsRaycastBodies(const std::array<float, 3>& origin,
                                                          const std::array<float, 3>& direction, double maxDistance,
                                                          uint32_t layerMask, uint32_t ignoreBody) {
    NOVA_NEED_WORLD();
    return g_world->raycastBodies(origin, direction, static_cast<float>(maxDistance), layerMask, ignoreBody);
}

Result<physics::RayHit> physicsSweepSphere(const std::array<float, 3>& origin, const std::array<float, 3>& direction, double maxDistance, double radius, uint32_t layerMask, uint32_t ignoreBody) {
    NOVA_NEED_WORLD();
    return g_world->sweepSphere(origin, direction, static_cast<float>(maxDistance), static_cast<float>(radius), layerMask, ignoreBody);
}

Result<std::vector<uint32_t>> physicsOverlapSphere(const std::array<float, 3>& center, double radius, uint32_t layerMask) {
    NOVA_NEED_WORLD();
    return g_world->overlapSphere(center, static_cast<float>(radius), layerMask);
}

Result<uint32_t> physicsCreateConstraint(const physics::ConstraintDesc& desc) {
    NOVA_NEED_WORLD();
    return g_world->createConstraint(desc);
}

Result<void> physicsRemoveConstraint(uint32_t id) {
    NOVA_NEED_WORLD();
    return g_world->removeConstraint(id);
}

Result<uint32_t> physicsCreateCharacter(const physics::CharacterDesc& desc) {
    NOVA_NEED_WORLD();
    return g_world->createCharacter(desc);
}

Result<void> physicsRemoveCharacter(uint32_t id) {
    NOVA_NEED_WORLD();
    return g_world->removeCharacter(id);
}

Result<physics::CharacterState> physicsUpdateCharacter(uint32_t id, const physics::CharacterInput& input, double dt) {
    NOVA_NEED_WORLD();
    return g_world->updateCharacter(id, input, static_cast<float>(dt));
}

Result<physics::CharacterState> physicsTeleportCharacter(uint32_t id, const std::array<float, 3>& position) {
    NOVA_NEED_WORLD();
    return g_world->teleportCharacter(id, position);
}

Result<physics::DebugLines> physicsDebugLines(const std::array<float, 3>& center, double radius, bool shapes) {
    NOVA_NEED_WORLD();
    return g_world->debugLines(center, static_cast<float>(radius), shapes);
}

Result<std::string> physicsStateHash() {
    NOVA_NEED_WORLD();
    return g_world->stateHash();
}

Result<physics::WorldStats> physicsStats() {
    NOVA_NEED_WORLD();
    return g_world->stats();
}

}  // namespace nova::script::api
