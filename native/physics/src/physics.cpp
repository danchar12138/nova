// Jolt-backed rigid-body world (see physics.h).

#include <Jolt/Jolt.h>

#include "nova/physics/physics.h"

#include <Jolt/Core/Factory.h>
#include <Jolt/Core/JobSystemThreadPool.h>
#include <Jolt/Core/TempAllocator.h>
#include <Jolt/Math/Quat.h>
#include <Jolt/Physics/Body/BodyActivationListener.h>
#include <Jolt/Physics/Body/BodyCreationSettings.h>
#include <Jolt/Physics/Body/BodyLock.h>
#include <Jolt/Physics/Character/CharacterVirtual.h>
#include <Jolt/Physics/Collision/BroadPhase/BroadPhaseLayer.h>
#include <Jolt/Physics/Collision/CastResult.h>
#include <Jolt/Physics/Collision/CollidePointResult.h>
#include <Jolt/Physics/Collision/CollisionCollectorImpl.h>
#include <Jolt/Physics/Collision/RayCast.h>
#include <Jolt/Physics/Collision/Shape/BoxShape.h>
#include <Jolt/Physics/Collision/Shape/CapsuleShape.h>
#include <Jolt/Physics/Collision/Shape/ConvexHullShape.h>
#include <Jolt/Physics/Collision/Shape/CylinderShape.h>
#include <Jolt/Physics/Collision/Shape/MeshShape.h>
#include <Jolt/Physics/Collision/Shape/RotatedTranslatedShape.h>
#include <Jolt/Physics/Collision/Shape/SphereShape.h>
#include <Jolt/Physics/Collision/ShapeCast.h>
#include <Jolt/Physics/Constraints/DistanceConstraint.h>
#include <Jolt/Physics/Constraints/FixedConstraint.h>
#include <Jolt/Physics/Constraints/HingeConstraint.h>
#include <Jolt/Physics/Constraints/PointConstraint.h>
#include <Jolt/Physics/Constraints/SliderConstraint.h>
#include <Jolt/Physics/PhysicsSettings.h>
#include <Jolt/Physics/PhysicsStepListener.h>
#include <Jolt/Physics/PhysicsSystem.h>
#include <Jolt/RegisterTypes.h>
#include <Jolt/Renderer/DebugRenderer.h>

#include <algorithm>
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <format>
#include <mutex>
#include <thread>
#include <unordered_set>

#include "nova/core/clock.h"
#include "nova/core/log.h"
#include "refit_mesh.h"

namespace nova::physics {
namespace {

using namespace JPH;
using namespace JPH::literals;

constexpr uint8_t kBpNonMoving = 0;
constexpr uint8_t kBpMoving = 1;
constexpr ObjectLayer kStaticBit = 0x100;   // object layer = user layer (0..15) | kStaticBit for static bodies

class BpLayers final : public BroadPhaseLayerInterface {
public:
    uint GetNumBroadPhaseLayers() const override { return 2; }
    BroadPhaseLayer GetBroadPhaseLayer(ObjectLayer layer) const override { return BroadPhaseLayer((layer & kStaticBit) ? kBpNonMoving : kBpMoving); }
#if defined(JPH_EXTERNAL_PROFILE) || defined(JPH_PROFILE_ENABLED)
    const char* GetBroadPhaseLayerName(BroadPhaseLayer layer) const override { return layer == BroadPhaseLayer(kBpNonMoving) ? "static" : "moving"; }
#endif
};

class ObjVsBp final : public ObjectVsBroadPhaseLayerFilter {
public:
    bool ShouldCollide(ObjectLayer layer, BroadPhaseLayer bp) const override {
        return (layer & kStaticBit) ? bp == BroadPhaseLayer(kBpMoving) : true;
    }
};

class LayerPairs final : public ObjectLayerPairFilter {
public:
    std::array<uint16_t, 16> mask;
    LayerPairs() { mask.fill(0xFFFF); }
    bool ShouldCollide(ObjectLayer a, ObjectLayer b) const override {
        if ((a & kStaticBit) && (b & kStaticBit)) return false;
        return (mask[a & 15] >> (b & 15)) & 1;
    }
};

/// Accepts the layers whose bit is set in `mask` (bit n = user layer n).
class MaskFilter final : public ObjectLayerFilter {
public:
    explicit MaskFilter(uint32_t m) : mask(m) {}
    bool ShouldCollide(ObjectLayer layer) const override { return (mask >> (layer & 15)) & 1; }
    uint32_t mask;
};

/// Skips one body and every sensor (rays and sweeps go through trigger volumes).
class QueryBodyFilter final : public BodyFilter {
public:
    explicit QueryBodyFilter(BodyID ignore) : ignored(ignore) {}
    bool ShouldCollide(const BodyID& id) const override { return id != ignored; }
    bool ShouldCollideLocked(const Body& body) const override { return !body.IsSensor(); }
    BodyID ignored;
};

Vec3 toVec(const std::array<float, 3>& v) { return Vec3(v[0], v[1], v[2]); }
Quat toQuat(const std::array<float, 4>& q) {
    Quat r(q[0], q[1], q[2], q[3]);
    return r.LengthSq() > 1.0e-12f ? r.Normalized() : Quat::sIdentity();
}
std::array<float, 3> fromVec(Vec3Arg v) { return {v.GetX(), v.GetY(), v.GetZ()}; }
std::array<float, 4> fromQuat(QuatArg q) { return {q.GetX(), q.GetY(), q.GetZ(), q.GetW()}; }

/// Slot tables: handle = generation << 24 | index; index 0 is never used so handle 0 means "none".
template <typename T>
class Handles {
public:
    uint32_t add(T value) {
        uint32_t index;
        if (!free_.empty()) {
            index = free_.back();
            free_.pop_back();
        } else {
            index = static_cast<uint32_t>(slots_.size()) + 1;
            slots_.emplace_back();
        }
        Slot& s = slots_[index - 1];
        s.used = true;
        s.value = std::move(value);
        ++count_;
        return (static_cast<uint32_t>(s.gen) << 24) | index;
    }
    T* get(uint32_t handle) {
        const uint32_t index = handle & 0xFFFFFF;
        if (index == 0 || index > slots_.size()) return nullptr;
        Slot& s = slots_[index - 1];
        return (s.used && s.gen == (handle >> 24)) ? &s.value : nullptr;
    }
    const T* get(uint32_t handle) const { return const_cast<Handles*>(this)->get(handle); }
    void remove(uint32_t handle) {
        if (!get(handle)) return;
        Slot& s = slots_[(handle & 0xFFFFFF) - 1];
        s.used = false;
        s.value = T{};
        s.gen = static_cast<uint8_t>(s.gen == 255 ? 1 : s.gen + 1);
        free_.push_back(handle & 0xFFFFFF);
        --count_;
    }
    size_t count() const { return count_; }
    template <typename F>
    void forEach(F&& f) const {
        for (size_t i = 0; i < slots_.size(); ++i) {
            if (slots_[i].used) f((static_cast<uint32_t>(slots_[i].gen) << 24) | static_cast<uint32_t>(i + 1), slots_[i].value);
        }
    }

private:
    struct Slot {
        T value{};
        uint8_t gen = 1;
        bool used = false;
    };
    std::vector<Slot> slots_;
    std::vector<uint32_t> free_;
    size_t count_ = 0;
};

struct BodyRec {
    BodyID id;
    uint32_t userData = 0;
    bool statik = false;
};

struct CharRec {
    Ref<CharacterVirtual> ch;
    uint32_t userData = 0;
    float height = 1.8f;
    float stepHeight = 0.35f;
    uint32_t layer = 0;
};

void joltTrace(const char* fmt, ...) {
    char buf[512];
    va_list args;
    va_start(args, fmt);
    vsnprintf(buf, sizeof(buf), fmt, args);
    va_end(args);
    log::debug("physics", "{}", buf);
}

void ensureJoltRegistered() {
    static std::once_flag once;
    std::call_once(once, [] {
        RegisterDefaultAllocator();
        Trace = joltTrace;
        Factory::sInstance = new Factory();
        RegisterTypes();
        registerRefitMesh();
    });
}

/// Line collector for the debug visualization: shapes are drawn as wireframes.
class LineRenderer final : public DebugRenderer {
public:
    LineRenderer() { Initialize(); }

    void DrawLine(RVec3Arg a, RVec3Arg b, ColorArg c) override {
        lines.positions.insert(lines.positions.end(), {a.GetX(), a.GetY(), a.GetZ(), b.GetX(), b.GetY(), b.GetZ()});
        lines.colors.push_back(c.GetUInt32());
    }
    void DrawTriangle(RVec3Arg a, RVec3Arg b, RVec3Arg c, ColorArg color, ECastShadow) override {
        DrawLine(a, b, color);
        DrawLine(b, c, color);
        DrawLine(c, a, color);
    }
    void DrawText3D(RVec3Arg, const string_view&, ColorArg, float) override {}

    struct Mesh final : public RefTargetVirtual, public RefTarget<Mesh> {
        std::vector<Float3> vertices;
        std::vector<uint32_t> indices;
        void AddRef() override { RefTarget<Mesh>::AddRef(); }
        void Release() override { RefTarget<Mesh>::Release(); }
    };
    Batch CreateTriangleBatch(const Triangle* triangles, int count) override {
        auto* m = new Mesh();
        for (int i = 0; i < count; ++i) {
            for (int k = 0; k < 3; ++k) {
                m->vertices.push_back(triangles[i].mV[k].mPosition);
                m->indices.push_back(static_cast<uint32_t>(i * 3 + k));
            }
        }
        return m;
    }
    Batch CreateTriangleBatch(const Vertex* vertices, int vertexCount, const uint32* indices, int indexCount) override {
        auto* m = new Mesh();
        for (int i = 0; i < vertexCount; ++i) m->vertices.push_back(vertices[i].mPosition);
        if (indices) m->indices.assign(indices, indices + indexCount);
        else for (int i = 0; i < vertexCount; ++i) m->indices.push_back(static_cast<uint32_t>(i));
        return m;
    }
    void DrawGeometry(RMat44Arg model, const AABox&, float, ColorArg color, const GeometryRef& geometry, ECullMode, ECastShadow, EDrawMode) override {
        if (geometry->mLODs.empty()) return;
        const Mesh* m = static_cast<const Mesh*>(geometry->mLODs[0].mTriangleBatch.GetPtr());
        // Only draw each triangle edge once per triangle; shapes are small, so no deduplication.
        for (size_t i = 0; i + 2 < m->indices.size(); i += 3) {
            RVec3 v[3];
            for (int k = 0; k < 3; ++k) v[k] = model * Vec3(m->vertices[m->indices[i + k]]);
            DrawTriangle(v[0], v[1], v[2], color, ECastShadow::Off);
        }
    }

    DebugLines lines;
};

class NearFilter final : public BodyDrawFilter {
public:
    NearFilter(Vec3 c, float r) : center(c), radius2(r * r) {}
    bool ShouldDraw(const Body& body) const override { return (body.GetCenterOfMassPosition() - center).LengthSq() <= radius2; }
    Vec3 center;
    float radius2;
};

}  // namespace

// ---------------------------------------------------------------------------------------------------------------------------

struct World::Impl : public ContactListener, public PhysicsStepListener {
    WorldDesc desc;
    BpLayers bpLayers;
    ObjVsBp objVsBp;
    LayerPairs pairs;
    std::unique_ptr<TempAllocatorImpl> temp;
    std::unique_ptr<JobSystemThreadPool> jobs;
    PhysicsSystem system;

    Handles<BodyRec> bodies;
    Handles<Ref<Constraint>> constraints;
    Handles<CharRec> characters;
    std::vector<uint32_t> handleOfBodyIndex;   // BodyID index -> body handle
    std::vector<uint8_t> flagsOfBodyIndex;     // 1 = report contact events, 2 = sensor
    std::vector<BodyID> prevActive;
    mutable std::vector<uint32_t> stamp;
    mutable uint32_t epoch = 0;
    bool contactsDropped = false;
    double lastStepMs = 0.0;

    std::mutex eventMutex;
    std::vector<ContactEvent> stepEvents;
    std::vector<ContactEvent> events;

    BodyInterface& bi() { return system.GetBodyInterfaceNoLock(); }
    const BodyInterface& bi() const { return system.GetBodyInterfaceNoLock(); }

    uint32_t handleOf(BodyID id) const {
        const uint32_t i = id.GetIndex();
        return i < handleOfBodyIndex.size() ? handleOfBodyIndex[i] : 0;
    }
    const BodyRec* rec(uint32_t handle) const { return bodies.get(handle); }

    // A sleeping neighbour cannot discover that its support moved or disappeared by itself.
    // Query each endpoint separately: teleportation does not sweep the space between them.
    void wakeNear(BodyID id, AABox bounds) {
        bounds.ExpandBy(Vec3::sReplicate(system.GetPhysicsSettings().mSpeculativeContactDistance));
        const ObjectLayer layer = bi().GetObjectLayer(id);
        bi().ActivateBodiesInAABox(bounds, DefaultBroadPhaseLayerFilter(objVsBp, layer),
                                   DefaultObjectLayerFilter(pairs, layer));
    }

    void wakeNear(BodyID id) {
        if (flagsOfBodyIndex[id.GetIndex()] & 2)
            return;  // Sensors do not support bodies.
        wakeNear(id, bi().GetShape(id)->GetLocalBounds().Transformed(bi().GetCenterOfMassTransform(id)));
    }

    std::vector<BodyID> moving;
    uint sample = 0, lastMeshMoves = 0;
    float inverseDt = 0;

    // Bounds for the entire path are already published. The step listener runs before collision jobs,
    // concurrently with broad phase preparation: never change the body's bounds or transform here.
    void OnStep(const PhysicsStepListenerContext&) override {
        ++sample;
        for (BodyID id : moving) {
            advanceRefitMesh(*bi().GetShape(id), sample, desc.substeps, inverseDt);
            bi().InvalidateContactCache(id);
        }
    }

    // Each manifold shares one velocity. Use its centroid on the mesh side, in shape-local coordinates.
    Vec3 surface(const Body& b, SubShapeID face, RVec3Arg base, const ContactPoints& contacts) const {
        if (!b.IsStatic() || contacts.empty())
            return Vec3::sZero();
        Vec3 center = Vec3::sZero();
        for (Vec3 p : contacts) center += p;
        const auto local = b.GetInverseCenterOfMassTransform() * (base + center / float(contacts.size()));
        return b.GetRotation() * refitMeshVelocity(*b.GetShape(), face, Vec3(local));
    }

    Vec3 relativeSurfaceVelocity(const Body& a, const Body& b, const ContactManifold& m) const {
        if (moving.empty())
            return Vec3::sZero();
        return surface(b, m.mSubShapeID2, m.mBaseOffset, m.mRelativeContactPointsOn2) -
               surface(a, m.mSubShapeID1, m.mBaseOffset, m.mRelativeContactPointsOn1);
    }
    void OnContactPersisted(const Body& a, const Body& b, const ContactManifold& m,
                            ContactSettings& settings) override {
        settings.mRelativeLinearSurfaceVelocity = relativeSurfaceVelocity(a, b, m);
    }
    void OnContactAdded(const Body& b1, const Body& b2, const ContactManifold& manifold,
                        ContactSettings& settings) override {
        settings.mRelativeLinearSurfaceVelocity = relativeSurfaceVelocity(b1, b2, manifold);
        report(b1, b2, &manifold, settings.mRelativeLinearSurfaceVelocity);
    }
    void OnContactRemoved(const SubShapeIDPair& pair) override {
        const uint32_t i1 = pair.GetBody1ID().GetIndex(), i2 = pair.GetBody2ID().GetIndex();
        if (i1 >= flagsOfBodyIndex.size() || i2 >= flagsOfBodyIndex.size()) return;
        const uint8_t f = flagsOfBodyIndex[i1] | flagsOfBodyIndex[i2];
        if (!f) return;
        uint32_t ha = handleOfBodyIndex[i1], hb = handleOfBodyIndex[i2];
        if (!ha || !hb) return;
        if (ha > hb) std::swap(ha, hb);
        ContactEvent e;
        e.kind = (f & 2) ? "sensorEnd" : "end";
        e.a = ha;
        e.b = hb;
        std::lock_guard lock(eventMutex);
        stepEvents.push_back(std::move(e));
    }
    void report(const Body& b1, const Body& b2, const ContactManifold* manifold, Vec3Arg relativeSurface) {
        const uint32_t i1 = b1.GetID().GetIndex(), i2 = b2.GetID().GetIndex();
        const uint8_t f = flagsOfBodyIndex[i1] | flagsOfBodyIndex[i2];
        if (!f) return;
        uint32_t ha = handleOfBodyIndex[i1], hb = handleOfBodyIndex[i2];
        if (!ha || !hb) return;
        const bool swap = ha > hb;
        ContactEvent e;
        e.kind = (f & 2) ? "sensorBegin" : "begin";
        e.a = swap ? hb : ha;
        e.b = swap ? ha : hb;
        const Body& first = swap ? b2 : b1;
        const Body& second = swap ? b1 : b2;
        e.userDataA = bodies.get(e.a) ? bodies.get(e.a)->userData : 0;
        e.userDataB = bodies.get(e.b) ? bodies.get(e.b)->userData : 0;
        const Vec3 n = swap ? -manifold->mWorldSpaceNormal : manifold->mWorldSpaceNormal;
        const RVec3 p = manifold->GetWorldSpaceContactPointOn1(0);
        e.point = {static_cast<float>(p.GetX()), static_cast<float>(p.GetY()), static_cast<float>(p.GetZ())};
        e.normal = fromVec(n);
        e.speed = (second.GetPointVelocity(p) - first.GetPointVelocity(p) + (swap ? -relativeSurface : relativeSurface))
                      .Dot(n);
        e.speed = std::max(0.0f, -e.speed);
        std::lock_guard lock(eventMutex);
        stepEvents.push_back(std::move(e));
    }

    void mergeStepEvents() {
        // Worker threads append in arbitrary order: sort so that the event list is the same on every run.
        auto rank = [](const std::string& k) { return k == "begin" ? 0 : k == "sensorBegin" ? 1 : k == "end" ? 2 : 3; };
        std::sort(stepEvents.begin(), stepEvents.end(), [&](const ContactEvent& x, const ContactEvent& y) {
            if (rank(x.kind) != rank(y.kind)) return rank(x.kind) < rank(y.kind);
            if (x.a != y.a) return x.a < y.a;
            if (x.b != y.b) return x.b < y.b;
            if (x.point != y.point) return x.point < y.point;
            return x.speed < y.speed;
        });
        stepEvents.erase(std::unique(stepEvents.begin(), stepEvents.end(), [](const ContactEvent& x, const ContactEvent& y) { return x.kind == y.kind && x.a == y.a && x.b == y.b; }),
                         stepEvents.end());
        for (ContactEvent& e : stepEvents) events.push_back(std::move(e));
        stepEvents.clear();
    }

    Result<ShapeRefC> makeShape(const BodyDesc& d, bool statik) {
        if (!(d.density > 0.0f) && d.mass <= 0.0f) return makeError(err::PHYSICS_1, "BodyDesc.density must be positive (or set mass)");
        ShapeSettings::ShapeResult sr;
        const float density = d.density > 0.0f ? d.density : 1000.0f;
        auto positive = [](float v) { return std::isfinite(v) && v > 0.0f; };
        if (d.shape == "box") {
            if (!positive(d.halfExtents[0]) || !positive(d.halfExtents[1]) || !positive(d.halfExtents[2])) return makeError(err::PHYSICS_1, "BodyDesc.halfExtents must be positive (metres)");
            const float minHalf = std::min({d.halfExtents[0], d.halfExtents[1], d.halfExtents[2]});
            BoxShapeSettings s(toVec(d.halfExtents), std::min(0.05f, minHalf * 0.5f));
            s.mDensity = density;
            sr = s.Create();
        } else if (d.shape == "sphere") {
            if (!positive(d.radius)) return makeError(err::PHYSICS_1, "BodyDesc.radius must be positive (metres)");
            SphereShapeSettings s(d.radius);
            s.mDensity = density;
            sr = s.Create();
        } else if (d.shape == "capsule") {
            if (!positive(d.radius) || !positive(d.halfHeight)) return makeError(err::PHYSICS_1, "BodyDesc.radius and halfHeight must be positive (metres)");
            CapsuleShapeSettings s(d.halfHeight, d.radius);
            s.mDensity = density;
            sr = s.Create();
        } else if (d.shape == "cylinder") {
            if (!positive(d.radius) || !positive(d.halfHeight)) return makeError(err::PHYSICS_1, "BodyDesc.radius and halfHeight must be positive (metres)");
            CylinderShapeSettings s(d.halfHeight, d.radius, std::min(0.05f, std::min(d.radius, d.halfHeight) * 0.5f));
            s.mDensity = density;
            sr = s.Create();
        } else if (d.shape == "hull") {
            if (d.points.size() < 12 || d.points.size() % 3 != 0) return makeError(err::PHYSICS_1, "a 'hull' shape needs BodyDesc.points with at least 4 points (x y z per point)");
            Array<Vec3> pts;
            for (size_t i = 0; i + 2 < d.points.size(); i += 3) pts.push_back(Vec3(d.points[i], d.points[i + 1], d.points[i + 2]));
            ConvexHullShapeSettings s(pts);
            s.mDensity = density;
            sr = s.Create();
        } else if (d.shape == "mesh" || d.shape == "refitMesh") {
            if (!statik)
                return makeError(err::PHYSICS_1, d.shape + " can only be static (use 'hull' for moving bodies)");
            if (d.vertices.size() < 9 || d.vertices.size() % 3 != 0 || d.indices.size() < 3 || d.indices.size() % 3 != 0) {
                return makeError(
                    err::PHYSICS_1,
                    d.shape + " needs BodyDesc.vertices (x y z per vertex) and BodyDesc.indices (3 per triangle)");
            }
            const uint32_t vertexCount = static_cast<uint32_t>(d.vertices.size() / 3);
            for (uint32_t i : d.indices) {
                if (i >= vertexCount) return makeError(err::PHYSICS_1, std::format("BodyDesc.indices refers to vertex {} but there are only {} vertices", i, vertexCount));
            }
            IndexedTriangleList tris;
            tris.reserve(d.indices.size() / 3);
            for (size_t i = 0; i + 2 < d.indices.size(); i += 3) tris.push_back(IndexedTriangle(d.indices[i], d.indices[i + 1], d.indices[i + 2]));
            VertexList verts;
            verts.reserve(vertexCount);
            for (size_t i = 0; i + 2 < d.vertices.size(); i += 3) verts.push_back(Float3(d.vertices[i], d.vertices[i + 1], d.vertices[i + 2]));
            if (d.shape == "refitMesh")
                return createRefitMesh(std::move(verts), std::move(tris), toVec(d.shapeOffset));
            MeshShapeSettings s(std::move(verts), std::move(tris));
            sr = s.Create();
        } else {
            return makeError(err::PHYSICS_1,
                             "BodyDesc.shape must be box, sphere, capsule, cylinder, hull, mesh or refitMesh, got '" +
                                 d.shape + "'");
        }
        if (sr.HasError()) return makeError(err::PHYSICS_1, std::format("shape '{}' could not be built: {}", d.shape, sr.GetError().c_str()));
        ShapeRefC shape = sr.Get();
        if (d.shapeOffset[0] != 0.0f || d.shapeOffset[1] != 0.0f || d.shapeOffset[2] != 0.0f) {
            RotatedTranslatedShapeSettings rt(toVec(d.shapeOffset), Quat::sIdentity(), shape);
            auto r = rt.Create();
            if (r.HasError()) return makeError(err::PHYSICS_1, std::format("shape offset failed: {}", r.GetError().c_str()));
            shape = r.Get();
        }
        return shape;
    }

    Result<BodyCreationSettings> makeSettings(const BodyDesc& d, ShapeRefC shape) {
        if (d.layer > 15) return makeError(err::PHYSICS_1, std::format("BodyDesc.layer must be 0..15, got {}", d.layer));
        EMotionType motion;
        if (d.motion == "static") motion = EMotionType::Static;
        else if (d.motion == "kinematic") motion = EMotionType::Kinematic;
        else if (d.motion == "dynamic") motion = EMotionType::Dynamic;
        else return makeError(err::PHYSICS_1, "BodyDesc.motion must be static, kinematic or dynamic, got '" + d.motion + "'");
        const ObjectLayer layer = static_cast<ObjectLayer>(d.layer | (motion == EMotionType::Static ? kStaticBit : 0));
        BodyCreationSettings s(shape, RVec3(d.position[0], d.position[1], d.position[2]), toQuat(d.rotation), motion, layer);
        s.mFriction = d.friction;
        s.mRestitution = d.restitution;
        s.mLinearDamping = d.linearDamping;
        s.mAngularDamping = d.angularDamping;
        s.mGravityFactor = d.gravityScale;
        s.mIsSensor = d.sensor;
        s.mAllowSleeping = d.allowSleeping;
        if (d.continuous) s.mMotionQuality = EMotionQuality::LinearCast;
        if (d.mass > 0.0f && motion == EMotionType::Dynamic) {
            s.mOverrideMassProperties = EOverrideMassProperties::CalculateInertia;
            s.mMassPropertiesOverride.mMass = d.mass;
        }
        return s;
    }

    uint32_t registerBody(BodyID id, const BodyDesc& d, bool statik) {
        BodyRec r;
        r.id = id;
        r.userData = d.userData;
        r.statik = statik;
        const uint32_t handle = bodies.add(r);
        const uint32_t index = id.GetIndex();
        if (handleOfBodyIndex.size() <= index) {
            handleOfBodyIndex.resize(desc.maxBodies + 1, 0);
            flagsOfBodyIndex.resize(desc.maxBodies + 1, 0);
            stamp.resize(desc.maxBodies + 1, 0);
        }
        handleOfBodyIndex[index] = handle;
        flagsOfBodyIndex[index] = static_cast<uint8_t>((d.contactEvents || d.sensor ? 1 : 0) | (d.sensor ? 2 : 0));
        return handle;
    }

    void unregisterBody(uint32_t handle) {
        const BodyRec* r = bodies.get(handle);
        if (!r) return;
        const uint32_t index = r->id.GetIndex();
        if (index < handleOfBodyIndex.size()) {
            handleOfBodyIndex[index] = 0;
            flagsOfBodyIndex[index] = 0;
        }
        bodies.remove(handle);
    }

    RayHit rayHit(const RRayCast& ray, const RayCastResult& best, Vec3 dir, float maxDistance) const {
        const RVec3 point = ray.GetPointOnRay(best.mFraction);
        Vec3 normal = Vec3::sAxisY();
        BodyLockRead lock(system.GetBodyLockInterfaceNoLock(), best.mBodyID);
        if (lock.Succeeded())
            normal = lock.GetBody().GetWorldSpaceSurfaceNormal(best.mSubShapeID2, point);
        return makeHit(best.mBodyID, best.mSubShapeID2, best.mFraction * maxDistance, point, normal, dir);
    }

    RayHit makeHit(const BodyID id, SubShapeID face, float distance, RVec3 point, Vec3 normal, Vec3 dir) const {
        RayHit h;
        h.hit = true;
        h.body = handleOf(id);
        h.triangle = sourceTriangle(*bi().GetShape(id), face);
        if (const BodyRec* r = rec(h.body)) h.userData = r->userData;
        h.distance = distance;
        h.point = {static_cast<float>(point.GetX()), static_cast<float>(point.GetY()), static_cast<float>(point.GetZ())};
        if (normal.Dot(dir) > 0.0f) normal = -normal;
        h.normal = fromVec(normal);
        return h;
    }
};

World::World() : impl_(std::make_unique<Impl>()) {}

World::~World() = default;

Result<std::unique_ptr<World>> World::create(const WorldDesc& desc) {
    ensureJoltRegistered();
    if (!desc.substeps || desc.substeps > INT32_MAX)
        return makeError(err::PHYSICS_1, "substeps must be a positive integer within int32");
    if (!(desc.penetrationSlop >= 0.0f) || !std::isfinite(desc.penetrationSlop))
        return makeError(err::PHYSICS_1, "penetrationSlop must be finite and nonnegative (metres)");
    if (desc.maxBodyPairs < 4 || desc.maxContactConstraints < 4)
        return makeError(err::PHYSICS_1, "maxBodyPairs and maxContactConstraints must each be at least 4");
    if (desc.maxBodies == 0 || desc.maxBodies > 0xFFFFFE) return makeError(err::PHYSICS_1, "WorldDesc.maxBodies must be 1..16777214");
    std::unique_ptr<World> w(new World());
    Impl& d = *w->impl_;
    d.desc = desc;
    // Scratch memory: the contact buffers dominate (about 0.5 KB per contact constraint) plus per-body arrays.
    const uint64_t autoBytes = 32ull * 1024 * 1024 + static_cast<uint64_t>(desc.maxContactConstraints) * 512 + static_cast<uint64_t>(desc.maxBodies) * 256;
    const uint64_t tempBytes = desc.tempMemoryMb ? static_cast<uint64_t>(desc.tempMemoryMb) * 1024 * 1024 : autoBytes;
    if (tempBytes > 0xFFFFFFFFull) return makeError(err::PHYSICS_1, "WorldDesc limits need more than 4 GB of scratch memory: lower maxContactConstraints or maxBodies");
    d.temp = std::make_unique<TempAllocatorImpl>(static_cast<uint>(tempBytes));
    uint32_t threads = desc.threads;
    if (threads == 0) {
        const uint32_t hw = std::max(1u, std::thread::hardware_concurrency());
        threads = hw > 3 ? hw - 2 : 1;
    }
    d.jobs = std::make_unique<JobSystemThreadPool>(cMaxPhysicsJobs, cMaxPhysicsBarriers, static_cast<int>(threads));
    d.system.Init(desc.maxBodies, 0, desc.maxBodyPairs, desc.maxContactConstraints, d.bpLayers, d.objVsBp, d.pairs);
    auto settings = d.system.GetPhysicsSettings();
    settings.mPenetrationSlop = desc.penetrationSlop;
    d.system.SetPhysicsSettings(settings);
    d.system.SetGravity(toVec(desc.gravity));
    d.system.SetContactListener(&d);
    d.handleOfBodyIndex.assign(desc.maxBodies + 1, 0);
    d.flagsOfBodyIndex.assign(desc.maxBodies + 1, 0);
    d.stamp.assign(desc.maxBodies + 1, 0);
    return w;
}

bool World::valid(uint32_t id) const { return impl_->bodies.get(id) != nullptr; }

Result<uint32_t> World::createBody(const BodyDesc& desc) {
    Impl& d = *impl_;
    const bool statik = desc.motion == "static";
    auto shape = d.makeShape(desc, statik);
    if (!shape) return shape.error();
    auto settings = d.makeSettings(desc, shape.value());
    if (!settings) return settings.error();
    Body* body = d.bi().CreateBody(settings.value());
    if (!body) return makeError(err::PHYSICS_1, std::format("the world is full ({} bodies): raise WorldDesc.maxBodies", d.desc.maxBodies));
    const EActivation act = (desc.motion == "static" || desc.sensor) ? EActivation::DontActivate : EActivation::Activate;
    d.bi().AddBody(body->GetID(), act);
    return d.registerBody(body->GetID(), desc, statik);
}

Result<std::vector<uint32_t>> World::createBodies(const BodyDesc& desc, const float* transforms, size_t count) {
    if (desc.shape == "refitMesh")
        return makeError(err::PHYSICS_1,
                         "refitMesh cannot share mutable vertices across addBodies, use addBody per surface");
    Impl& d = *impl_;
    const bool statik = desc.motion == "static";
    auto shape = d.makeShape(desc, statik);
    if (!shape) return shape.error();
    auto settings = d.makeSettings(desc, shape.value());
    if (!settings) return settings.error();
    std::vector<uint32_t> handles;
    handles.reserve(count);
    constexpr size_t kChunk = 2048;
    std::vector<BodyID> chunk;
    chunk.reserve(kChunk);
    size_t i = 0;
    while (i < count) {
        chunk.clear();
        const size_t end = std::min(count, i + kChunk);
        for (; i < end; ++i) {
            const float* t = transforms + i * 7;
            BodyCreationSettings s = settings.value();
            s.mPosition = RVec3(t[0], t[1], t[2]);
            s.mRotation = toQuat({t[3], t[4], t[5], t[6]});
            Body* body = d.bi().CreateBody(s);
            if (!body) {
                for (BodyID id : chunk) d.bi().DestroyBody(id);
                for (uint32_t h : handles) {
                    const BodyRec* r = d.bodies.get(h);
                    if (r) {
                        d.bi().RemoveBody(r->id);
                        d.bi().DestroyBody(r->id);
                    }
                    d.unregisterBody(h);
                }
                return makeError(err::PHYSICS_1, std::format("the world is full ({} bodies): raise WorldDesc.maxBodies", d.desc.maxBodies));
            }
            chunk.push_back(body->GetID());
            handles.push_back(d.registerBody(body->GetID(), desc, statik));
        }
        const EActivation act = (desc.motion == "static" || desc.sensor) ? EActivation::DontActivate : EActivation::Activate;
        BodyInterface::AddState state = d.bi().AddBodiesPrepare(chunk.data(), static_cast<int>(chunk.size()));
        d.bi().AddBodiesFinalize(chunk.data(), static_cast<int>(chunk.size()), state, act);
    }
    return handles;
}

Result<void> World::removeBody(uint32_t id) {
    Impl& d = *impl_;
    const BodyRec* r = d.rec(id);
    if (!r) return makeError(err::HANDLE_1, std::format("physics body {} was removed or never existed", id));
    d.wakeNear(r->id);
    std::erase(d.moving, r->id);
    d.bi().RemoveBody(r->id);
    d.bi().DestroyBody(r->id);
    d.unregisterBody(id);
    return {};
}

#define NOVA_BODY(id)                                                                                         \
    const BodyRec* r = impl_->rec(id);                                                                       \
    if (!r) return makeError(err::HANDLE_1, std::format("physics body {} was removed or never existed", id))

Result<MeshUpdate> World::updateMesh(uint32_t id, const std::vector<float>& positions, int32_t first, bool move) {
    NOVA_BODY(id);
    auto& bi = impl_->bi();
    auto shape = bi.GetShape(r->id);
    AABox affected;
    auto result = updateRefitMesh(*shape, positions, first, move ? impl_->desc.substeps : 0, affected);
    if (result && move && result.value().changedVertices)
        impl_->moving.push_back(r->id);
    if (!result || !affected.IsValid())
        return result;
    bi.NotifyShapeChanged(r->id, shape->GetCenterOfMass(), false, EActivation::DontActivate);
    if (!(impl_->flagsOfBodyIndex[r->id.GetIndex()] & 2))
        impl_->wakeNear(r->id, affected.Transformed(bi.GetCenterOfMassTransform(r->id)));
    return result;
}

Result<void> World::setTransform(uint32_t id, const std::array<float, 3>& position, const std::array<float, 4>& rotation) {
    NOVA_BODY(id);
    auto& bi = impl_->bi();
    const RVec3 target(position[0], position[1], position[2]);
    const Quat orientation = toQuat(rotation);
    RVec3 oldPosition;
    Quat oldRotation;
    bi.GetPositionAndRotation(r->id, oldPosition, oldRotation);
    const bool changed = oldPosition != target || (oldRotation != orientation && oldRotation != -orientation);
    if (changed)
        impl_->wakeNear(r->id);
    bi.SetPositionAndRotation(r->id, target, orientation, EActivation::Activate);
    if (changed)
        impl_->wakeNear(r->id);
    return {};
}

Result<void> World::moveKinematic(uint32_t id, const std::array<float, 3>& position, const std::array<float, 4>& rotation, float dt) {
    NOVA_BODY(id);
    if (!(dt > 0.0f)) return makeError(err::PHYSICS_1, "moveKinematic: dt must be positive (seconds)");
    impl_->bi().MoveKinematic(r->id, RVec3(position[0], position[1], position[2]), toQuat(rotation), dt);
    return {};
}

Result<void> World::setVelocity(uint32_t id, const std::array<float, 3>& linear, const std::array<float, 3>& angular) {
    NOVA_BODY(id);
    impl_->bi().SetLinearAndAngularVelocity(r->id, toVec(linear), toVec(angular));
    return {};
}

Result<void> World::applyImpulse(uint32_t id, const std::array<float, 3>& impulse, const std::array<float, 3>* atPoint) {
    NOVA_BODY(id);
    if (atPoint) impl_->bi().AddImpulse(r->id, toVec(impulse), RVec3(atPoint->at(0), atPoint->at(1), atPoint->at(2)));
    else impl_->bi().AddImpulse(r->id, toVec(impulse));
    return {};
}

Result<void> World::applyForce(uint32_t id, const std::array<float, 3>& force) {
    NOVA_BODY(id);
    impl_->bi().AddForce(r->id, toVec(force));
    return {};
}

Result<BodyState> World::bodyState(uint32_t id) const {
    NOVA_BODY(id);
    const BodyInterface& bi = impl_->bi();
    BodyState s;
    RVec3 p;
    Quat q;
    bi.GetPositionAndRotation(r->id, p, q);
    s.position = {static_cast<float>(p.GetX()), static_cast<float>(p.GetY()), static_cast<float>(p.GetZ())};
    s.rotation = fromQuat(q);
    s.linearVelocity = fromVec(bi.GetLinearVelocity(r->id));
    s.angularVelocity = fromVec(bi.GetAngularVelocity(r->id));
    s.active = bi.IsActive(r->id);
    s.userData = r->userData;
    return s;
}

Result<void> World::setLayerCollision(uint32_t a, uint32_t b, bool collide) {
    if (a > 15 || b > 15) return makeError(err::PHYSICS_1, "layers are 0..15");
    auto& m = impl_->pairs.mask;
    if (collide) {
        m[a] = static_cast<uint16_t>(m[a] | (1u << b));
        m[b] = static_cast<uint16_t>(m[b] | (1u << a));
    } else {
        m[a] = static_cast<uint16_t>(m[a] & ~(1u << b));
        m[b] = static_cast<uint16_t>(m[b] & ~(1u << a));
    }
    return {};
}

Result<void> World::step(float dt) {
    Impl& d = *impl_;
    if (!(dt > 0.0f) || dt > 0.1f || !std::isfinite(float(d.desc.substeps) / dt))
        return makeError(err::PHYSICS_1,
                         "physicsStep: expected dt in (0, 0.1] seconds with a representable collision frequency");
    const uint64_t t0 = nowNs();
    d.sample = 0;
    d.lastMeshMoves = 0;
    if (!d.moving.empty()) {
        d.inverseDt = 1.0f / dt;
        for (BodyID id : d.moving) d.bi().SetUseManifoldReduction(id, false);
        d.system.AddStepListener(&d);
    }
    const auto errors = d.system.Update(dt, static_cast<int>(d.desc.substeps), d.temp.get(), d.jobs.get());
    if (!d.moving.empty()) {
        d.system.RemoveStepListener(&d);
        for (BodyID id : d.moving) {
            auto shape = d.bi().GetShape(id);
            finishRefitMesh(*shape);
            d.bi().SetUseManifoldReduction(id, true);
            d.bi().NotifyShapeChanged(id, shape->GetCenterOfMass(), false, EActivation::DontActivate);
        }
        if (d.sample)
            d.lastMeshMoves = uint(d.moving.size());
        d.moving.clear();
    }
    d.contactsDropped = errors != EPhysicsUpdateError::None;
    if (!d.contactsDropped)
        d.mergeStepEvents();
    d.lastStepMs = static_cast<double>(nowNs() - t0) / 1.0e6;
    if (d.contactsDropped) {
        // Do not deliver partial begin/end events during an unrelated later step.
        d.stepEvents.clear();
        std::string reason;
        if ((errors & EPhysicsUpdateError::BodyPairCacheFull) != EPhysicsUpdateError::None)
            reason += std::format(" body pairs (maxBodyPairs={})", d.desc.maxBodyPairs);
        if ((errors & EPhysicsUpdateError::ManifoldCacheFull) != EPhysicsUpdateError::None)
            reason += std::format(" manifolds (maxContactConstraints={})", d.desc.maxContactConstraints);
        if ((errors & EPhysicsUpdateError::ContactConstraintsFull) != EPhysicsUpdateError::None)
            reason += std::format(" constraints (maxContactConstraints={})", d.desc.maxContactConstraints);
        return makeError(
            err::PHYSICS_1,
            "physicsStep advanced with contacts dropped. Increase capacity and restart from the previous state:" +
                reason);
    }
    return {};
}

size_t World::readActive(uint8_t* out, size_t capacityBytes) const {
    Impl& d = *impl_;
    BodyIDVector active;
    d.system.GetActiveBodies(EBodyType::RigidBody, active);
    ++d.epoch;
    size_t count = 0;
    const size_t capacity = capacityBytes / 32;
    auto emit = [&](BodyID id) {
        const uint32_t handle = d.handleOf(id);
        if (!handle) return;
        if (out && count < capacity) {
            RVec3 p;
            Quat q;
            d.bi().GetPositionAndRotation(id, p, q);
            uint8_t* o = out + count * 32;
            const float f[7] = {static_cast<float>(p.GetX()), static_cast<float>(p.GetY()), static_cast<float>(p.GetZ()), q.GetX(), q.GetY(), q.GetZ(), q.GetW()};
            std::memcpy(o, &handle, 4);
            std::memcpy(o + 4, f, 28);
        }
        ++count;
    };
    // Deterministic order: by handle index (Jolt's active list order depends on thread timing).
    std::sort(active.begin(), active.end(), [&](BodyID a, BodyID b) { return a.GetIndex() < b.GetIndex(); });
    for (BodyID id : active) {
        d.stamp[id.GetIndex()] = d.epoch;
        emit(id);
    }
    for (BodyID id : d.prevActive) {
        if (d.stamp[id.GetIndex()] != d.epoch && d.handleOf(id)) emit(id);   // fell asleep since the last call: send the final pose
    }
    d.prevActive.assign(active.begin(), active.end());
    return count;
}

std::vector<ContactEvent> World::drainEvents() {
    std::vector<ContactEvent> out;
    out.swap(impl_->events);
    return out;
}

RayHit World::raycast(const std::array<float, 3>& origin, const std::array<float, 3>& direction, float maxDistance, uint32_t layerMask, uint32_t ignoreBody) const {
    const Impl& d = *impl_;
    Vec3 dir = toVec(direction);
    if (!(dir.LengthSq() > 1.0e-12f) || !(maxDistance > 0.0f)) return {};
    dir = dir.Normalized();
    RRayCast ray(RVec3(origin[0], origin[1], origin[2]), dir * maxDistance);
    RayCastResult result;
    const BodyRec* ign = d.rec(ignoreBody);
    if (!d.system.GetNarrowPhaseQuery().CastRay(ray, result, DefaultBroadPhaseLayerFilter(d.objVsBp, 0), MaskFilter(layerMask), QueryBodyFilter(ign ? ign->id : BodyID()))) return {};
    return d.rayHit(ray, result, dir, maxDistance);
}

std::vector<RayHit> World::raycastBodies(const std::array<float, 3>& origin, const std::array<float, 3>& direction,
                                         float maxDistance, uint32_t layerMask, uint32_t ignoreBody) const {
    const Impl& d = *impl_;
    Vec3 dir = toVec(direction);
    if (!(dir.LengthSq() > 1.0e-12f) || !(maxDistance > 0.0f))
        return {};
    dir = dir.Normalized();
    RRayCast ray(RVec3(origin[0], origin[1], origin[2]), dir * maxDistance);
    const BodyRec* ign = d.rec(ignoreBody);
    AllHitCollisionCollector<CastRayCollector> hits;
    d.system.GetNarrowPhaseQuery().CastRay(ray, RayCastSettings{}, hits, DefaultBroadPhaseLayerFilter(d.objVsBp, 0),
                                           MaskFilter(layerMask), QueryBodyFilter(ign ? ign->id : BodyID()));
    hits.Sort();
    std::vector<RayHit> out;
    std::unordered_set<uint32_t> seen;
    for (const auto& hit : hits.mHits) {
        if (seen.insert(hit.mBodyID.GetIndexAndSequenceNumber()).second)
            out.push_back(d.rayHit(ray, hit, dir, maxDistance));
    }
    return out;
}

RayHit World::sweepSphere(const std::array<float, 3>& origin, const std::array<float, 3>& direction, float maxDistance, float radius, uint32_t layerMask, uint32_t ignoreBody) const {
    const Impl& d = *impl_;
    Vec3 dir = toVec(direction);
    if (!(dir.LengthSq() > 1.0e-12f) || !(maxDistance > 0.0f) || !(radius > 0.0f)) return {};
    dir = dir.Normalized();
    SphereShape sphere(radius);
    sphere.SetEmbedded();
    const RVec3 start(origin[0], origin[1], origin[2]);
    RShapeCast cast = RShapeCast::sFromWorldTransform(&sphere, Vec3::sReplicate(1.0f), RMat44::sTranslation(start), dir * maxDistance);
    ShapeCastSettings settings;
    settings.mReturnDeepestPoint = true;
    ClosestHitCollisionCollector<CastShapeCollector> collector;
    const BodyRec* ign = d.rec(ignoreBody);
    d.system.GetNarrowPhaseQuery().CastShape(cast, settings, start, collector, DefaultBroadPhaseLayerFilter(d.objVsBp, 0), MaskFilter(layerMask), QueryBodyFilter(ign ? ign->id : BodyID()));
    if (!collector.HadHit()) return {};
    const ShapeCastResult& hit = collector.mHit;
    const RVec3 point = start + hit.mContactPointOn2;
    return d.makeHit(hit.mBodyID2, hit.mSubShapeID2, hit.mFraction * maxDistance, point,
                     -hit.mPenetrationAxis.Normalized(), dir);
}

std::vector<uint32_t> World::overlapSphere(const std::array<float, 3>& center, float radius, uint32_t layerMask) const {
    const Impl& d = *impl_;
    std::vector<uint32_t> out;
    if (!(radius > 0.0f)) return out;
    SphereShape sphere(radius);
    sphere.SetEmbedded();
    const RVec3 c(center[0], center[1], center[2]);
    AllHitCollisionCollector<CollideShapeCollector> collector;
    CollideShapeSettings settings;
    d.system.GetNarrowPhaseQuery().CollideShape(&sphere, Vec3::sReplicate(1.0f), RMat44::sTranslation(c), settings, c, collector, DefaultBroadPhaseLayerFilter(d.objVsBp, 0), MaskFilter(layerMask), QueryBodyFilter(BodyID()));
    for (const CollideShapeResult& hit : collector.mHits) {
        const uint32_t h = d.handleOf(hit.mBodyID2);
        if (h) out.push_back(h);
    }
    std::sort(out.begin(), out.end());
    out.erase(std::unique(out.begin(), out.end()), out.end());
    return out;
}

Result<uint32_t> World::createConstraint(const ConstraintDesc& desc) {
    Impl& d = *impl_;
    const BodyRec* ra = d.rec(desc.bodyA);
    if (!ra) return makeError(err::HANDLE_1, std::format("ConstraintDesc.bodyA {} was removed or never existed", desc.bodyA));
    const BodyRec* rb = desc.bodyB ? d.rec(desc.bodyB) : nullptr;
    if (desc.bodyB && !rb) return makeError(err::HANDLE_1, std::format("ConstraintDesc.bodyB {} was removed or never existed", desc.bodyB));
    const BodyLockInterface& locks = d.system.GetBodyLockInterfaceNoLock();
    Body* a = locks.TryGetBody(ra->id);
    Body* b = rb ? locks.TryGetBody(rb->id) : &Body::sFixedToWorld;
    if (!a || !b) return makeError(err::PHYSICS_1, "createConstraint: a body could not be locked");
    const RVec3 anchor(desc.anchor[0], desc.anchor[1], desc.anchor[2]);
    Vec3 axis = toVec(desc.axis);
    if (axis.LengthSq() < 1.0e-12f) axis = Vec3::sAxisY();
    axis = axis.Normalized();
    const bool limited = desc.limitMax >= desc.limitMin;
    Constraint* c = nullptr;
    if (desc.type == "fixed") {
        FixedConstraintSettings s;
        s.mAutoDetectPoint = true;
        c = s.Create(*a, *b);
    } else if (desc.type == "point") {
        PointConstraintSettings s;
        s.mSpace = EConstraintSpace::WorldSpace;
        s.mPoint1 = s.mPoint2 = anchor;
        c = s.Create(*a, *b);
    } else if (desc.type == "hinge") {
        HingeConstraintSettings s;
        s.mSpace = EConstraintSpace::WorldSpace;
        s.mPoint1 = s.mPoint2 = anchor;
        s.mHingeAxis1 = s.mHingeAxis2 = axis;
        s.mNormalAxis1 = s.mNormalAxis2 = axis.GetNormalizedPerpendicular();
        if (limited) {
            s.mLimitsMin = desc.limitMin;
            s.mLimitsMax = desc.limitMax;
        }
        c = s.Create(*a, *b);
    } else if (desc.type == "slider") {
        SliderConstraintSettings s;
        s.mSpace = EConstraintSpace::WorldSpace;
        s.mAutoDetectPoint = true;
        s.SetSliderAxis(axis);
        if (limited) {
            s.mLimitsMin = desc.limitMin;
            s.mLimitsMax = desc.limitMax;
        }
        c = s.Create(*a, *b);
    } else if (desc.type == "distance") {
        DistanceConstraintSettings s;
        s.mSpace = EConstraintSpace::WorldSpace;
        s.mPoint1 = anchor;
        s.mPoint2 = rb ? b->GetCenterOfMassPosition() : anchor + RVec3(0, 0, 0);
        if (limited) {
            s.mMinDistance = desc.limitMin;
            s.mMaxDistance = desc.limitMax;
        }
        c = s.Create(*a, *b);
    } else {
        return makeError(err::PHYSICS_1, "ConstraintDesc.type must be fixed, point, hinge, distance or slider, got '" + desc.type + "'");
    }
    d.system.AddConstraint(c);
    return d.constraints.add(Ref<Constraint>(c));
}

Result<void> World::removeConstraint(uint32_t id) {
    Impl& d = *impl_;
    Ref<Constraint>* c = d.constraints.get(id);
    if (!c) return makeError(err::HANDLE_1, std::format("physics constraint {} was removed or never existed", id));
    d.system.RemoveConstraint(c->GetPtr());
    d.constraints.remove(id);
    return {};
}

Result<uint32_t> World::createCharacter(const CharacterDesc& desc) {
    Impl& d = *impl_;
    if (!(desc.radius > 0.0f) || !(desc.height > desc.radius * 2.0f)) return makeError(err::PHYSICS_1, "CharacterDesc: radius must be positive and height larger than 2 * radius (metres)");
    if (desc.layer > 15) return makeError(err::PHYSICS_1, "CharacterDesc.layer must be 0..15");
    const float cylinderHalf = (desc.height - 2.0f * desc.radius) * 0.5f;
    RefConst<Shape> capsule = new CapsuleShape(cylinderHalf, desc.radius);
    RefConst<Shape> shape = RotatedTranslatedShapeSettings(Vec3(0, desc.height * 0.5f, 0), Quat::sIdentity(), capsule).Create().Get();   // origin at the feet
    CharacterVirtualSettings s;
    s.mShape = shape;
    s.mUp = Vec3::sAxisY();
    s.mSupportingVolume = Plane(Vec3::sAxisY(), -desc.radius);   // below the bottom sphere of the capsule
    s.mMaxSlopeAngle = DegreesToRadians(desc.maxSlopeDegrees);
    s.mMass = desc.mass;
    s.mMaxStrength = desc.pushStrength;
    s.mInnerBodyShape = shape;
    s.mInnerBodyLayer = static_cast<ObjectLayer>(desc.layer);
    Ref<CharacterVirtual> ch = new CharacterVirtual(&s, RVec3(desc.position[0], desc.position[1], desc.position[2]), Quat::sIdentity(), 0, &d.system);
    CharRec rec;
    rec.ch = ch;
    rec.userData = desc.userData;
    rec.height = desc.height;
    rec.stepHeight = desc.stepHeight;
    rec.layer = desc.layer;
    return d.characters.add(std::move(rec));
}

Result<void> World::removeCharacter(uint32_t id) {
    if (!impl_->characters.get(id)) return makeError(err::HANDLE_1, std::format("physics character {} was removed or never existed", id));
    impl_->characters.remove(id);
    return {};
}

namespace {
CharacterState readCharacter(const CharRec& rec, const std::vector<uint32_t>& handleOfIndex) {
    CharacterState s;
    const RVec3 p = rec.ch->GetPosition();
    s.position = {static_cast<float>(p.GetX()), static_cast<float>(p.GetY()), static_cast<float>(p.GetZ())};
    s.velocity = fromVec(rec.ch->GetLinearVelocity());
    s.onGround = rec.ch->GetGroundState() == CharacterBase::EGroundState::OnGround;
    s.slipping = rec.ch->GetGroundState() == CharacterBase::EGroundState::OnSteepGround;
    s.groundNormal = fromVec(rec.ch->GetGroundNormal());
    const BodyID ground = rec.ch->GetGroundBodyID();
    if (!ground.IsInvalid() && ground.GetIndex() < handleOfIndex.size()) s.groundBody = handleOfIndex[ground.GetIndex()];
    return s;
}
}  // namespace

Result<CharacterState> World::updateCharacter(uint32_t id, const CharacterInput& input, float dt) {
    Impl& d = *impl_;
    CharRec* rec = d.characters.get(id);
    if (!rec) return makeError(err::HANDLE_1, std::format("physics character {} was removed or never existed", id));
    if (!(dt > 0.0f)) return makeError(err::PHYSICS_1, "updateCharacter: dt must be positive (seconds)");
    CharacterVirtual& ch = *rec->ch;
    const Vec3 gravity = d.system.GetGravity();
    const Vec3 current = ch.GetLinearVelocity();
    const Vec3 groundVel = ch.GetGroundVelocity();
    const bool onGround = ch.GetGroundState() == CharacterBase::EGroundState::OnGround;
    Vec3 wanted(input.velocity[0], 0.0f, input.velocity[2]);
    Vec3 v;
    if (onGround && (current.GetY() - groundVel.GetY()) <= 0.1f) {
        v = Vec3(wanted.GetX() + groundVel.GetX(), groundVel.GetY() + (input.jumpSpeed > 0.0f ? input.jumpSpeed : 0.0f), wanted.GetZ() + groundVel.GetZ());
    } else {
        const float blend = std::clamp(input.airControl * dt * 10.0f, 0.0f, 1.0f);
        const Vec3 horizontal(current.GetX() + (wanted.GetX() - current.GetX()) * blend, 0.0f, current.GetZ() + (wanted.GetZ() - current.GetZ()) * blend);
        v = horizontal + Vec3(0.0f, current.GetY() + gravity.GetY() * dt, 0.0f);
    }
    ch.SetLinearVelocity(v);
    CharacterVirtual::ExtendedUpdateSettings eus;
    eus.mWalkStairsStepUp = Vec3(0.0f, rec->stepHeight, 0.0f);
    eus.mStickToFloorStepDown = Vec3(0.0f, -rec->stepHeight - 0.15f, 0.0f);
    DefaultBroadPhaseLayerFilter bpFilter(d.objVsBp, static_cast<ObjectLayer>(rec->layer));
    DefaultObjectLayerFilter objFilter(d.pairs, static_cast<ObjectLayer>(rec->layer));
    IgnoreSingleBodyFilter bodyFilter(ch.GetInnerBodyID());
    ch.ExtendedUpdate(dt, gravity, eus, bpFilter, objFilter, bodyFilter, {}, *d.temp);
    return readCharacter(*rec, d.handleOfBodyIndex);
}

Result<CharacterState> World::teleportCharacter(uint32_t id, const std::array<float, 3>& position) {
    Impl& d = *impl_;
    CharRec* rec = d.characters.get(id);
    if (!rec) return makeError(err::HANDLE_1, std::format("physics character {} was removed or never existed", id));
    rec->ch->SetPosition(RVec3(position[0], position[1], position[2]));
    rec->ch->SetLinearVelocity(Vec3::sZero());
    DefaultBroadPhaseLayerFilter bpFilter(d.objVsBp, static_cast<ObjectLayer>(rec->layer));
    DefaultObjectLayerFilter objFilter(d.pairs, static_cast<ObjectLayer>(rec->layer));
    IgnoreSingleBodyFilter bodyFilter(rec->ch->GetInnerBodyID());
    rec->ch->RefreshContacts(bpFilter, objFilter, bodyFilter, {}, *d.temp);
    return readCharacter(*rec, d.handleOfBodyIndex);
}

DebugLines World::debugLines(const std::array<float, 3>& center, float radius, bool wireframeShapes) const {
    Impl& d = *impl_;
    LineRenderer renderer;
    BodyManager::DrawSettings settings;
    settings.mDrawShape = wireframeShapes;
    settings.mDrawShapeWireframe = true;
    settings.mDrawBoundingBox = !wireframeShapes;
    settings.mDrawVelocity = false;
    NearFilter filter(toVec(center), radius);
    d.system.DrawBodies(settings, &renderer, &filter);
    d.system.DrawConstraints(&renderer);
    return std::move(renderer.lines);
}

std::string World::stateHash() const {
    const Impl& d = *impl_;
    uint64_t h = 1469598103934665603ull;
    auto mix = [&h](const void* data, size_t n) {
        const auto* p = static_cast<const uint8_t*>(data);
        for (size_t i = 0; i < n; ++i) {
            h ^= p[i];
            h *= 1099511628211ull;
        }
    };
    d.bodies.forEach([&](uint32_t handle, const BodyRec& r) {
        if (r.statik) return;
        RVec3 p;
        Quat q;
        d.bi().GetPositionAndRotation(r.id, p, q);
        const Vec3 lv = d.bi().GetLinearVelocity(r.id), av = d.bi().GetAngularVelocity(r.id);
        const float f[13] = {static_cast<float>(p.GetX()), static_cast<float>(p.GetY()), static_cast<float>(p.GetZ()), q.GetX(), q.GetY(), q.GetZ(), q.GetW(),
                             lv.GetX(), lv.GetY(), lv.GetZ(), av.GetX(), av.GetY(), av.GetZ()};
        mix(&handle, 4);
        mix(f, sizeof(f));
    });
    d.characters.forEach([&](uint32_t handle, const CharRec& r) {
        const RVec3 p = r.ch->GetPosition();
        const Vec3 v = r.ch->GetLinearVelocity();
        const float f[6] = {static_cast<float>(p.GetX()), static_cast<float>(p.GetY()), static_cast<float>(p.GetZ()), v.GetX(), v.GetY(), v.GetZ()};
        mix(&handle, 4);
        mix(f, sizeof(f));
    });
    return std::format("{:016x}", h);
}

WorldStats World::stats() const {
    const Impl& d = *impl_;
    WorldStats s;
    s.substeps = d.desc.substeps;
    s.penetrationSlop = d.system.GetPhysicsSettings().mPenetrationSlop;
    s.pendingMeshMoves = uint(d.moving.size());
    s.lastMeshMoves = d.lastMeshMoves;
    s.lastMeshSamples = d.sample;
    s.contactsDropped = d.contactsDropped;
    s.bodies = static_cast<uint32_t>(d.bodies.count());
    s.activeBodies = d.system.GetNumActiveBodies(EBodyType::RigidBody);
    s.constraints = static_cast<uint32_t>(d.constraints.count());
    s.characters = static_cast<uint32_t>(d.characters.count());
    s.lastStepMs = d.lastStepMs;
    return s;
}

}  // namespace nova::physics
