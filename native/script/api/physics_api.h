#pragma once

// Native physics API as seen by scripts (see gpu_api.h for the annotation rules). One world per process: physicsCreate builds
// it, physicsDestroy removes it (hot reload does this automatically). Types are in nova/physics/physics.h.

#include <array>
#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"
#include "nova/physics/physics.h"

namespace nova::script::api {

// @fn
/// Creates the physics world (replaces an existing one). Units are metres, kilograms and seconds.
Result<void> physicsCreate(const physics::WorldDesc& desc);

// @fn
/// Destroys the world and every body in it.
void physicsDestroy();

// @fn
/// True while a world exists.
bool physicsAlive();

// @fn
/// Creates a body and returns its handle.
Result<uint32_t> physicsCreateBody(const physics::BodyDesc& desc);

// @fn
/// Creates one body per 28 bytes (7 float32: x y z qx qy qz qw) of `transforms`, all with the shape and material of `desc`
/// (its position and rotation are ignored). Much faster than calling physicsCreateBody in a loop.
Result<std::vector<uint32_t>> physicsCreateBodies(const physics::BodyDesc& desc, std::span<const uint8_t> transforms);

// @fn
/// Update refitMesh local XYZ in metres. first = -1 requires all vertices, otherwise starts at that zero-based vertex.
/// move queues a copied target for the next world step. false edits the current shape immediately.
Result<physics::MeshUpdate> physicsUpdateMesh(uint32_t id, const std::vector<float>& positions, int32_t first,
                                              bool move);

// @fn
/// Removes a body.
Result<void> physicsRemoveBody(uint32_t id);

// @fn
/// True while the handle refers to a live body.
bool physicsBodyValid(uint32_t id);

// @fn
/// Teleports a body (metres, quaternion x y z w); wakes it up.
Result<void> physicsSetTransform(uint32_t id, const std::array<float, 3>& position, const std::array<float, 4>& rotation);

// @fn
/// Moves a kinematic body to a pose over `dt` seconds so that bodies it touches get the right velocity.
Result<void> physicsMoveKinematic(uint32_t id, const std::array<float, 3>& position, const std::array<float, 4>& rotation, double dt);

// @fn
/// Sets linear (m/s) and angular (rad/s) velocity.
Result<void> physicsSetVelocity(uint32_t id, const std::array<float, 3>& linear, const std::array<float, 3>& angular);

// @fn
/// Applies an impulse (N*s) at the centre of mass, or at `point` (world space, metres) when given 3 numbers.
Result<void> physicsApplyImpulse(uint32_t id, const std::array<float, 3>& impulse, const std::vector<float>& point);

// @fn
/// Applies a force (N) for the next step.
Result<void> physicsApplyForce(uint32_t id, const std::array<float, 3>& force);

// @fn
/// Pose, velocities and activity of one body.
Result<physics::BodyState> physicsBodyState(uint32_t id);

// @fn
/// Makes layers `a` and `b` (0..15) collide or not. Applies to all bodies; all pairs collide by default.
Result<void> physicsSetLayerCollision(uint32_t a, uint32_t b, bool collide);

// @fn
/// Advances the world by `dt` seconds (use a fixed step, at most 0.1 s) with the world's collision substeps.
Result<void> physicsStep(double dt);

// @fn
/// Writes 32-byte records (u32 handle, f32 x y z, f32 qx qy qz qw) for every awake body into `out`; returns the record count
/// (larger than out.byteLength / 32 means the buffer was too small and the rest was dropped).
Result<uint32_t> physicsReadActive(std::span<uint8_t> out);

// @fn
/// Returns and clears the contact and sensor events collected by the steps since the last call.
Result<std::vector<physics::ContactEvent>> physicsDrainEvents();

// @fn
/// Closest hit of a ray (direction need not be normalized) against bodies on the layers in `layerMask` (bit n = layer n),
/// ignoring sensors and the body `ignoreBody` (0 = none).
Result<physics::RayHit> physicsRaycast(const std::array<float, 3>& origin, const std::array<float, 3>& direction, double maxDistance, uint32_t layerMask, uint32_t ignoreBody);

// @fn
/// First hit per distinct body, nearest first, with the same filters as physicsRaycast.
Result<std::vector<physics::RayHit>> physicsRaycastBodies(const std::array<float, 3>& origin,
                                                          const std::array<float, 3>& direction, double maxDistance,
                                                          uint32_t layerMask, uint32_t ignoreBody);

// @fn
/// Closest hit of a sphere swept along `direction` (see physicsRaycast).
Result<physics::RayHit> physicsSweepSphere(const std::array<float, 3>& origin, const std::array<float, 3>& direction, double maxDistance, double radius, uint32_t layerMask, uint32_t ignoreBody);

// @fn
/// Handles of the bodies overlapping a sphere (metres).
Result<std::vector<uint32_t>> physicsOverlapSphere(const std::array<float, 3>& center, double radius, uint32_t layerMask);

// @fn
/// Creates a constraint between two bodies (or a body and the world).
Result<uint32_t> physicsCreateConstraint(const physics::ConstraintDesc& desc);

// @fn
/// Removes a constraint.
Result<void> physicsRemoveConstraint(uint32_t id);

// @fn
/// Creates a kinematic character controller (capsule, walks stairs and slopes, pushes bodies).
Result<uint32_t> physicsCreateCharacter(const physics::CharacterDesc& desc);

// @fn
/// Removes a character.
Result<void> physicsRemoveCharacter(uint32_t id);

// @fn
/// Moves a character for `dt` seconds with the given wishes; call it once per step, before physicsStep.
Result<physics::CharacterState> physicsUpdateCharacter(uint32_t id, const physics::CharacterInput& input, double dt);

// @fn
/// Teleports a character (feet position, metres) and clears its velocity.
Result<physics::CharacterState> physicsTeleportCharacter(uint32_t id, const std::array<float, 3>& position);

// @fn
/// Wireframe lines of the bodies within `radius` metres of `center`, and of all constraints.
Result<physics::DebugLines> physicsDebugLines(const std::array<float, 3>& center, double radius, bool shapes);

// @fn
/// 16 hex digits for nonstatic body transforms and velocities plus character positions and velocities. Excludes
/// collision geometry.
Result<std::string> physicsStateHash();

// @fn
/// Body, constraint and character counts and the wall time of the last step.
Result<physics::WorldStats> physicsStats();

}  // namespace nova::script::api
