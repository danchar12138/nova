#pragma once

// Rigid-body physics on Jolt. One `World` per process, used from the game thread only. Bodies are
// addressed by 32-bit handles (generation in the top 8 bits, never 0), so a stale handle is detected instead of hitting
// another body. Structs marked `// @struct` are the script-visible types (tools/bindgen); units are SI (metres,
// kilograms, seconds, radians).

#include <array>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::physics {

// @struct
struct WorldDesc {
    std::array<float, 3> gravity = {0.0f, -9.81f, 0.0f};  // m/s^2
    uint32_t substeps = 1;          // positive collision samples per step, including interpolated mesh targets
    float penetrationSlop = 0.02f;  // allowed overlap before position correction (metres), not a hard maximum
    uint32_t maxBodies = 65536;
    uint32_t maxBodyPairs = 65536;
    uint32_t maxContactConstraints = 65536;
    uint32_t threads = 0;     // worker threads; 0 = hardware threads minus two. The result does not depend on it.
    uint32_t tempMemoryMb = 0;    // per-step scratch memory; 0 = derived from the limits above
};

// @struct
struct BodyDesc {
    std::string shape = "box";  // box | sphere | capsule | cylinder | hull | mesh | refitMesh (meshes require static)
    std::array<float, 3> halfExtents = {0.5f, 0.5f, 0.5f};   // box, metres
    float radius = 0.5f;                    // sphere, capsule, cylinder; metres
    float halfHeight = 0.5f;                // capsule and cylinder: half the length of the straight part, metres
    std::vector<float> points;              // hull: x y z per point, metres
    std::vector<float> vertices;            // mesh: x y z per vertex, metres
    std::vector<uint32_t> indices;          // mesh: three vertex indices per triangle
    std::array<float, 3> shapeOffset = {0.0f, 0.0f, 0.0f};   // centre of the shape relative to the body origin, metres
    std::array<float, 3> position = {0.0f, 0.0f, 0.0f};      // metres
    std::array<float, 4> rotation = {0.0f, 0.0f, 0.0f, 1.0f};   // quaternion x y z w
    std::string motion = "dynamic";         // static | kinematic | dynamic
    uint32_t layer = 0;                     // collision layer 0..15 (see Physics.setLayerCollision)
    float friction = 0.5f;
    float restitution = 0.0f;               // collision restitution (弹跳系数、恢复系数), unitless, default 0
    float density = 1000.0f;                // kg/m^3, used when mass is 0
    float mass = 0.0f;                      // kg; 0 = from density and shape volume
    float linearDamping = 0.05f;            // 1/s
    float angularDamping = 0.05f;           // 1/s
    float gravityScale = 1.0f;
    bool sensor = false;                    // reports overlaps but never pushes anything
    bool allowSleeping = true;
    bool continuous = false;                // continuous collision for fast small bodies
    bool contactEvents = false;             // report begin/end events for this body (sensors always report)
    uint32_t userData = 0;                  // returned in events and queries
};

// @struct
struct BodyState {
    std::array<float, 3> position = {0.0f, 0.0f, 0.0f};          // metres
    std::array<float, 4> rotation = {0.0f, 0.0f, 0.0f, 1.0f};    // quaternion x y z w
    std::array<float, 3> linearVelocity = {0.0f, 0.0f, 0.0f};    // m/s
    std::array<float, 3> angularVelocity = {0.0f, 0.0f, 0.0f};   // rad/s
    bool active = false;                    // false while asleep or static
    uint32_t userData = 0;
};

// @struct
struct MeshUpdate {
    uint32_t changedVertices = 0;  // changed XYZ triples
    uint32_t refitTriangles = 0;   // triangles in affected leaves, including unchanged neighbours
    uint32_t refitNodes = 0;       // updated leaf and internal bounding boxes
    uint64_t storageBytes = 0;     // retained CPU shape storage, excluding allocator overhead
};

// @struct
struct RayHit {
    int32_t triangle = -1;  // original zero-based triangle for refitMesh, otherwise -1
    bool hit = false;
    uint32_t body = 0;                      // handle of the body that was hit
    uint32_t userData = 0;
    float distance = 0.0f;                  // metres from the origin
    std::array<float, 3> point = {0.0f, 0.0f, 0.0f};
    std::array<float, 3> normal = {0.0f, 0.0f, 0.0f};   // surface normal facing the origin
};

// @struct
struct ContactEvent {
    std::string kind;                       // begin | end | sensorBegin | sensorEnd
    uint32_t a = 0;                         // body handles (a < b)
    uint32_t b = 0;
    uint32_t userDataA = 0;
    uint32_t userDataB = 0;
    std::array<float, 3> point = {0.0f, 0.0f, 0.0f};    // metres, world space (begin events)
    std::array<float, 3> normal = {0.0f, 0.0f, 0.0f};   // from a to b
    float speed = 0.0f;                     // relative speed along the normal at the start of contact, m/s
};

// @struct
struct ConstraintDesc {
    std::string type = "fixed";             // fixed | point | hinge | distance | slider
    uint32_t bodyA = 0;
    uint32_t bodyB = 0;                     // 0 = the world
    std::array<float, 3> anchor = {0.0f, 0.0f, 0.0f};   // world-space anchor, metres
    std::array<float, 3> axis = {0.0f, 1.0f, 0.0f};     // hinge and slider axis, world space
    float limitMin = 0.0f;                  // hinge: radians, slider: metres, distance: minimum length; ignored when limitMax < limitMin
    float limitMax = -1.0f;                 // hinge: radians, slider: metres, distance: maximum length
};

// @struct
struct CharacterDesc {
    std::array<float, 3> position = {0.0f, 0.0f, 0.0f};   // feet position, metres
    float radius = 0.35f;                   // metres
    float height = 1.8f;                    // total height in metres
    float maxSlopeDegrees = 50.0f;          // steeper ground is not walkable
    float stepHeight = 0.35f;               // metres the character walks up without jumping
    float mass = 80.0f;                     // kg, used when pushing bodies
    float pushStrength = 100.0f;            // N, force limit when pushing dynamic bodies
    uint32_t layer = 0;
    uint32_t userData = 0;
};

// @struct
struct CharacterInput {
    std::array<float, 3> velocity = {0.0f, 0.0f, 0.0f};   // wanted horizontal velocity in m/s (y is ignored)
    float jumpSpeed = 0.0f;                 // upward speed when on the ground, m/s; 0 = no jump
    float airControl = 0.25f;               // 0..1, share of the wanted velocity applied while airborne
};

// @struct
struct CharacterState {
    std::array<float, 3> position = {0.0f, 0.0f, 0.0f};   // feet, metres
    std::array<float, 3> velocity = {0.0f, 0.0f, 0.0f};   // m/s
    bool onGround = false;  // grounded on a walkable surface (角色着地). Steep support sets slipping instead.
    bool slipping = false;  // standing on ground that is too steep (陡坡打滑)
    std::array<float, 3> groundNormal = {0.0f, 1.0f, 0.0f};
    uint32_t groundBody = 0;
};

// @struct
struct DebugLines {
    std::vector<float> positions;           // 6 floats per line: x0 y0 z0 x1 y1 z1, metres
    std::vector<uint32_t> colors;           // one 0xAABBGGRR per line
};

// @struct
struct WorldStats {
    uint32_t substeps = 0;          // collision samples per step
    float penetrationSlop = 0;      // actual position correction tolerance in metres
    uint32_t pendingMeshMoves = 0;  // bodies with a queued mesh target
    uint32_t lastMeshMoves = 0;     // bodies advanced by the last step
    uint32_t lastMeshSamples = 0;   // substeps executed with moving surfaces
    bool contactsDropped = false;   // last step ran out of pair, manifold or contact constraint capacity
    uint32_t bodies = 0;
    uint32_t activeBodies = 0;
    uint32_t constraints = 0;
    uint32_t characters = 0;
    double lastStepMs = 0.0;                // wall time of the last step() call
};

class World {
public:
    static Result<std::unique_ptr<World>> create(const WorldDesc& desc);
    ~World();
    World(const World&) = delete;
    World& operator=(const World&) = delete;

    Result<uint32_t> createBody(const BodyDesc& desc);
    /// Creates one body per 7 floats (x y z qx qy qz qw) of `transforms`; all share the shape and material of `desc`.
    Result<std::vector<uint32_t>> createBodies(const BodyDesc& desc, const float* transforms, size_t count);
    Result<void> removeBody(uint32_t id);
    Result<MeshUpdate> updateMesh(uint32_t id, const std::vector<float>& positions, int32_t first, bool move);
    bool valid(uint32_t id) const;

    Result<void> setTransform(uint32_t id, const std::array<float, 3>& position, const std::array<float, 4>& rotation);
    /// Moves a kinematic body so that it arrives at the pose after `dt` seconds (keeps contact velocities right).
    Result<void> moveKinematic(uint32_t id, const std::array<float, 3>& position, const std::array<float, 4>& rotation, float dt);
    Result<void> setVelocity(uint32_t id, const std::array<float, 3>& linear, const std::array<float, 3>& angular);
    Result<void> applyImpulse(uint32_t id, const std::array<float, 3>& impulse, const std::array<float, 3>* atPoint);
    Result<void> applyForce(uint32_t id, const std::array<float, 3>& force);
    Result<BodyState> bodyState(uint32_t id) const;
    Result<void> setLayerCollision(uint32_t a, uint32_t b, bool collide);

    /// Advances the simulation by `dt` seconds (use a fixed value, at most 0.1 s), with `substeps` collision steps.
    Result<void> step(float dt);
    /// Writes the pose of every awake body (and of bodies that fell asleep since the last call) as 32-byte records
    /// (u32 handle, 3 x f32 position, 4 x f32 rotation) into `out`; returns the number of records (may exceed capacity).
    size_t readActive(uint8_t* out, size_t capacityBytes) const;
    std::vector<ContactEvent> drainEvents();

    RayHit raycast(const std::array<float, 3>& origin, const std::array<float, 3>& direction, float maxDistance, uint32_t layerMask, uint32_t ignoreBody) const;
    std::vector<RayHit> raycastBodies(const std::array<float, 3>& origin, const std::array<float, 3>& direction,
                                      float maxDistance, uint32_t layerMask, uint32_t ignoreBody) const;
    RayHit sweepSphere(const std::array<float, 3>& origin, const std::array<float, 3>& direction, float maxDistance, float radius, uint32_t layerMask, uint32_t ignoreBody) const;
    std::vector<uint32_t> overlapSphere(const std::array<float, 3>& center, float radius, uint32_t layerMask) const;

    Result<uint32_t> createConstraint(const ConstraintDesc& desc);
    Result<void> removeConstraint(uint32_t id);

    Result<uint32_t> createCharacter(const CharacterDesc& desc);
    Result<void> removeCharacter(uint32_t id);
    Result<CharacterState> updateCharacter(uint32_t id, const CharacterInput& input, float dt);
    Result<CharacterState> teleportCharacter(uint32_t id, const std::array<float, 3>& position);

    /// Lines for the bodies, shapes and constraints near `center` (within `radius` metres).
    DebugLines debugLines(const std::array<float, 3>& center, float radius, bool wireframeShapes) const;
    /// Hash of nonstatic body transforms and velocities plus character positions and velocities. Excludes shape data.
    std::string stateHash() const;
    WorldStats stats() const;

private:
    World();
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::physics
