// Fixed topology keeps full precision vertices and stable triangle identities. Jolt builds the initial tree
// and handles the narrow phase. Motion targets are validated before stepping and sampled before each narrow phase.
#include "refit_mesh.h"

#include <Jolt/AABBTree/AABBTreeBuilder.h>
#include <Jolt/Geometry/RayAABox.h>
#include <Jolt/Geometry/RayTriangle.h>
#include <Jolt/Physics/Collision/ActiveEdges.h>
#include <Jolt/Physics/Collision/CastConvexVsTriangles.h>
#include <Jolt/Physics/Collision/CastResult.h>
#include <Jolt/Physics/Collision/CastSphereVsTriangles.h>
#include <Jolt/Physics/Collision/CollideConvexVsTriangles.h>
#include <Jolt/Physics/Collision/CollideShape.h>
#include <Jolt/Physics/Collision/CollideSoftBodyVerticesVsTriangles.h>
#include <Jolt/Physics/Collision/CollideSphereVsTriangles.h>
#include <Jolt/Physics/Collision/CollisionDispatch.h>
#include <Jolt/Physics/Collision/PhysicsMaterial.h>
#include <Jolt/Physics/Collision/RayCast.h>
#include <Jolt/Physics/Collision/Shape/SphereShape.h>
#include <Jolt/Physics/Collision/TransformedShape.h>
#include <Jolt/Renderer/DebugRenderer.h>
#include <Jolt/TriangleSplitter/TriangleSplitterMean.h>

#include <algorithm>
#include <bit>
#include <cmath>
#include <format>
#include <numeric>

#include "nova/core/changed_ranges.h"

namespace nova::physics {
namespace {
using namespace JPH;
constexpr auto subtype = EShapeSubType::User1;
constexpr uint none = UINT32_MAX;

struct Face {
    Vec3 normal;
    std::array<uint, 3> index;
    uint source;
    std::array<uint, 3> neighbour{none, none, none};
};

struct Node {
    AABox box;
    uint parent, skip, first, count;
};

bool validNormal(Vec3Arg n) {
    return std::isfinite(n.LengthSq()) && !n.IsNearZero();
}

class RefitMesh final : public Shape {
public:
    JPH_OVERRIDE_NEW_DELETE
    RefitMesh(VertexList input, const IndexedTriangleList& triangles, Vec3Arg offset)
        : Shape(EShapeType::User1, subtype),
          origin(offset),
          bits(std::bit_width(uint(triangles.size()))),
          vertices(std::move(input)) {
        TriangleSplitterMean splitter(vertices, triangles);
        AABBTreeBuilder builder(splitter, 8);
        AABBTreeBuilderStats stats;
        const auto* root = builder.Build(stats);
        nodes.reserve(stats.mNodeCount);
        faces.reserve(triangles.size());
        // Store preorder escape indices for stackless traversal, independent of the builder's allocation order.
        auto add = [&](auto&& self, const AABBTreeBuilder::Node* node, uint parent) -> void {
            const uint id = uint(nodes.size());
            nodes.push_back({node->mBounds, parent, 0, uint(faces.size()), node->mNumTriangles});
            if (node->HasChildren()) {
                self(self, node->GetChild(0, builder.GetNodes()), id);
                self(self, node->GetChild(1, builder.GetNodes()), id);
            } else {
                for (uint i = 0; i < node->mNumTriangles; ++i) {
                    const auto& t = builder.GetTriangles()[node->mTrianglesBegin + i];
                    const auto* v = t.mIdx;
                    faces.push_back({(point(v[1]) - point(v[0])).Cross(point(v[2]) - point(v[0])).Normalized(),
                                     {v[0], v[1], v[2]},
                                     t.mUserData});
                }
            }
            nodes[id].skip = uint(nodes.size());
        };
        add(add, root, none);
        dirty.resize(nodes.size());
        buildLinks();
    }

    Vec3 point(uint index) const { return Vec3(vertices[index]); }
    uint faceIndex(SubShapeID id) const {
        SubShapeID rest;
        return id.PopID(bits, rest);
    }
    int32_t source(SubShapeID id) const {
        const uint index = faceIndex(id);
        return index < faces.size() ? static_cast<int32_t>(faces[index].source) : -1;
    }
    bool MustBeStatic() const override { return true; }
    Vec3 GetCenterOfMass() const override { return origin; }
    AABox GetLocalBounds() const override { return path.empty() ? nodes.front().box : motionBounds; }
    uint GetSubShapeIDBitsRecursive() const override { return bits; }
    float GetInnerRadius() const override { return 0; }
    float GetVolume() const override { return 0; }
    MassProperties GetMassProperties() const override { return {}; }
    const PhysicsMaterial* GetMaterial(const SubShapeID&) const override { return PhysicsMaterial::sDefault; }
    Vec3 GetSurfaceNormal(const SubShapeID& id, Vec3Arg) const override { return faces[faceIndex(id)].normal; }
    Stats GetStats() const override {
        return {sizeof(*this) + vertices.capacity() * sizeof(Float3) + faces.capacity() * sizeof(Face) +
                    nodes.capacity() * sizeof(Node) + (offsets.capacity() + links.capacity()) * sizeof(uint) +
                    dirty.capacity() + path.capacity() * sizeof(Travel) + moving.capacity() * sizeof(MotionRun),
                uint(faces.size())};
    }
    void GetSupportingFace(const SubShapeID& id, Vec3Arg, Vec3Arg scale, Mat44Arg transform,
                           SupportingFace& out) const override {
        const auto& f = faces[faceIndex(id)];
        out.resize(3);
        for (uint j = 0; j < 3; ++j) out[j] = transform * (scale * point(f.index[j]));
        if (ScaleHelpers::IsInsideOut(scale))
            std::swap(out[1], out[2]);
    }
    void GetSubmergedVolume(Mat44Arg, Vec3Arg, const Plane&, float& total, float& submerged,
                            Vec3& center JPH_IF_DEBUG_RENDERER(, RVec3Arg)) const override {
        total = submerged = 0;
        center = Vec3::sZero();
    }
#ifdef JPH_DEBUG_RENDERER
    void Draw(DebugRenderer* renderer, RMat44Arg transform, Vec3Arg scale, ColorArg color, bool, bool) const override {
        for (const auto& f : faces)
            renderer->DrawTriangle(transform * (point(f.index[0]) * scale), transform * (point(f.index[1]) * scale),
                                   transform * (point(f.index[2]) * scale), color);
    }
#endif

    Result<MeshUpdate> update(const std::vector<float>& positions, int32_t first, uint steps, AABox& affected) {
        if (!path.empty())
            return makeError(err::PHYSICS_1, "moveMesh already pending on this body, step before another mesh edit");
        const size_t count = positions.size() / 3;
        if (first < -1 || !count || positions.size() % 3 || (first == -1 && count != vertices.size()) ||
            size_t(std::max(0, first)) + count > vertices.size())
            return makeError(err::PHYSICS_1, std::format("{}: expected {} XYZ triples or a nonempty range "
                                                         "within {} vertices, got {} floats at vertex {}",
                                                         steps ? "moveMesh" : "updateMesh", vertices.size(),
                                                         vertices.size(), positions.size(), first));
        const uint start = uint(std::max(0, first));
        MeshUpdate report;
        report.storageBytes = GetStats().mSizeBytes;
        // Committed vertices are already finite. Compare the packed triples before scanning scalar
        // values or reserving substep paths. A changed block can still contain stationary vertices.
        static_assert(sizeof(Float3) == 3 * sizeof(float));
        const auto edits = changedRanges(vertices.data() + start, positions.data(), uint(count), sizeof(Float3));
        auto proposed = [&](uint v) {
            const uint i = v - start;
            if (i >= count)
                return point(v);
            const auto* p = positions.data() + 3 * i;
            return Vec3(p[0], p[1], p[2]);
        };
        for (auto [begin, end] : edits) {
            for (uint i = begin; i < end; ++i) {
                const uint v = start + i;
                const Vec3 target = proposed(v);
                if (!std::isfinite(target.GetX()) || !std::isfinite(target.GetY()) || !std::isfinite(target.GetZ()))
                    return makeError(err::PHYSICS_1, std::format("{}: expected finite local XYZ positions in metres",
                                                                 steps ? "moveMesh" : "updateMesh"));
                if (point(v) == target)
                    continue;
                ++report.changedVertices;
                if (steps && offsets[v] != offsets[v + 1])
                    affected.Encapsulate(target);
            }
        }
        if (!report.changedVertices)
            return report;
        // Fully moving poses need every leaf. Avoid tracing each triangle corner to the same ancestors.
        if (report.changedVertices == vertices.size()) {
            std::fill(dirty.begin(), dirty.end(), 1);
        } else {
            for (auto [begin, end] : edits) {
                for (uint i = begin; i < end; ++i) {
                    const uint v = start + i;
                    if (point(v) == proposed(v))
                        continue;
                    for (uint k = offsets[v]; k < offsets[v + 1]; ++k)
                        for (uint n = links[k]; n != none && !dirty[n]; n = nodes[n].parent) dirty[n] = 1;
                }
            }
        }
        // Validate affected leaves against every sampled pose before publishing anything.
        for (uint i = 0; i < nodes.size();) {
            if (!dirty[i]) {
                i = nodes[i].skip;
                continue;
            }
            const auto& n = nodes[i];
            for (uint j = n.first; j < n.first + n.count; ++j) {
                const auto& f = faces[j];
                const Vec3 a = proposed(f.index[0]), b = proposed(f.index[1]), c = proposed(f.index[2]);
                if (!validNormal((b - a).Cross(c - a)))
                    return reject(f, steps, std::max(1u, steps));
                if (steps > 1) {
                    const Vec3 p = point(f.index[0]), q = point(f.index[1]), r = point(f.index[2]);
                    const Vec3 da = a - p, db = b - q, dc = c - r;
                    for (uint step = 1; step < steps; ++step) {
                        const float t = float(step) / float(steps);
                        const Vec3 x = p + da * t;
                        if (!validNormal((q + db * t - x).Cross(r + dc * t - x)))
                            return reject(f, steps, step);
                    }
                }
            }
            if (steps && n.count)
                affected.Encapsulate(n.box);
            ++i;
        }
        if (steps) {
            // Allocate after validation. Only moving vertices occupy a path, even within one block.
            path.resize(report.changedVertices);
            moving.clear();
            uint j = 0;
            for (auto [begin, end] : edits) {
                for (uint v = start + begin; v < start + end; ++v) {
                    const Vec3 target = proposed(v);
                    if (point(v) == target)
                        continue;
                    if (moving.empty() || moving.back().end != v)
                        moving.push_back({v, v + 1, j});
                    else
                        ++moving.back().end;
                    path[j].from = vertices[v];
                    target.StoreFloat3(&path[j++].to);
                }
            }
            motionBounds = nodes.front().box;
            if (affected.IsValid())
                motionBounds.Encapsulate(affected);
            report.storageBytes = GetStats().mSizeBytes;
            return report;
        }
        for (auto [begin, end] : edits)
            for (uint i = begin; i < end; ++i) proposed(start + i).StoreFloat3(&vertices[start + i]);
        refresh(affected, report, true);
        return report;
    }

    void advance(uint sample, uint steps, float inverseDt) {
        rate = inverseDt;
        const float t = float(sample) / float(steps);
        for (auto [first, end, i] : moving) {
            for (uint v = first; v < end; ++v, ++i) {
                if (sample == steps)
                    vertices[v] = path[i].to;
                else {
                    const Vec3 a(path[i].from);
                    (a + (Vec3(path[i].to) - a) * t).StoreFloat3(&vertices[v]);
                }
            }
        }
        AABox affected;
        MeshUpdate report;
        refresh(affected, report, sample == steps);
    }

    void finish() { path.clear(); }

    Vec3 velocity(SubShapeID id, Vec3Arg p) const {
        const uint j = faceIndex(id);
        if (path.empty() || j >= faces.size())
            return Vec3::sZero();
        const auto& v = faces[j].index;
        const Vec3 a = point(v[0]), ab = point(v[1]) - a, ac = point(v[2]) - a;
        const Vec3 cross = ab.Cross(ac);
        const float inv = 1.0f / cross.LengthSq();
        const float b = std::clamp((p - a).Cross(ac).Dot(cross) * inv, 0.0f, 1.0f);
        const float c = std::clamp(ab.Cross(p - a).Dot(cross) * inv, 0.0f, 1.0f - b);
        auto delta = [&](uint vertex) {
            auto it = std::lower_bound(moving.begin(), moving.end(), vertex,
                                       [](const auto& run, uint v) { return run.end <= v; });
            if (it == moving.end() || vertex < it->first)
                return Vec3::sZero();
            const uint i = it->offset + (vertex - it->first);
            return Vec3(path[i].to) - Vec3(path[i].from);
        };
        return (delta(v[0]) * (1.0f - b - c) + delta(v[1]) * b + delta(v[2]) * c) * rate;
    }

    Result<MeshUpdate> reject(const Face& face, uint steps, uint sample) {
        std::fill(dirty.begin(), dirty.end(), 0);
        path.clear();
        return makeError(
            err::PHYSICS_1,
            std::format("{}: triangle {} would be degenerate or overflow float32 at sample {}, previous mesh kept",
                        steps ? "moveMesh" : "updateMesh", face.source, sample));
    }

    void refresh(AABox& affected, MeshUpdate& report, bool last) {
        // Every dirty node has a dirty path to the root. Visit only those paths, children first.
        auto refit = [&](auto&& self, uint i) -> void {
            if (!dirty[i])
                return;
            if (last)
                dirty[i] = 0;
            ++report.refitNodes;
            Node& n = nodes[i];
            if (!n.count) {
                const uint left = i + 1, right = nodes[left].skip;
                self(self, left);
                self(self, right);
                n.box = nodes[left].box;
                n.box.Encapsulate(nodes[right].box);
                return;
            }
            affected.Encapsulate(n.box);
            n.box = AABox();
            report.refitTriangles += n.count;
            for (uint j = n.first; j < n.first + n.count; ++j) {
                Face& f = faces[j];
                const Vec3 a = point(f.index[0]), b = point(f.index[1]), c = point(f.index[2]);
                f.normal = (b - a).Cross(c - a).Normalized();
                n.box.Encapsulate(a);
                n.box.Encapsulate(b);
                n.box.Encapsulate(c);
            }
            affected.Encapsulate(n.box);
        };
        refit(refit, 0);
    }

    template <class Test, class Visit>
    void visit(Test test, Visit visitFace) const {
        for (uint i = 0; i < nodes.size();) {
            const auto& n = nodes[i];
            if (!test(n.box)) {
                i = n.skip;
                continue;
            }
            ++i;
            for (uint j = n.first; j < n.first + n.count; ++j) {
                const auto& v = faces[j].index;
                if (!visitFace(j, point(v[0]), point(v[1]), point(v[2])))
                    return;
            }
        }
    }

    bool CastRay(const RayCast& ray, const SubShapeIDCreator& id, RayCastResult& hit) const override {
        const RayInvDirection inv(ray.mDirection);
        bool found = false;
        visit([&](const AABox& b) { return RayAABoxHits(ray.mOrigin, inv, b.mMin, b.mMax, hit.mFraction); },
              [&](uint j, Vec3Arg a, Vec3Arg b, Vec3Arg c) {
                  const float t = RayTriangle(ray.mOrigin, ray.mDirection, a, b, c);
                  if (t < hit.mFraction) {
                      hit.mFraction = t;
                      hit.mSubShapeID2 = id.PushID(j, bits).GetID();
                      found = true;
                  }
                  return true;
              });
        return found;
    }
    void CastRay(const RayCast& ray, const RayCastSettings& settings, const SubShapeIDCreator& id,
                 CastRayCollector& hits, const ShapeFilter& filter) const override {
        if (!filter.ShouldCollide(this, id.GetID()))
            return;
        const RayInvDirection inv(ray.mDirection);
        visit(
            [&](const AABox& b) { return RayAABoxHits(ray.mOrigin, inv, b.mMin, b.mMax, hits.GetEarlyOutFraction()); },
            [&](uint j, Vec3Arg a, Vec3Arg b, Vec3Arg c) {
                if (settings.mBackFaceModeTriangles == EBackFaceMode::IgnoreBackFaces &&
                    faces[j].normal.Dot(ray.mDirection) > 0)
                    return true;
                const float t = RayTriangle(ray.mOrigin, ray.mDirection, a, b, c);
                if (t < hits.GetEarlyOutFraction()) {
                    RayCastResult hit;
                    hit.mBodyID = TransformedShape::sGetBodyID(hits.GetContext());
                    hit.mFraction = t;
                    hit.mSubShapeID2 = id.PushID(j, bits).GetID();
                    hits.AddHit(hit);
                }
                return !hits.ShouldEarlyOut();
            });
    }
    void CollidePoint(Vec3Arg p, const SubShapeIDCreator& id, CollidePointCollector& hits,
                      const ShapeFilter& filter) const override {
        sCollidePointUsingRayCast(*this, p, id, hits, filter);
    }
    void CollideSoftBodyVertices(Mat44Arg transform, Vec3Arg scale, const CollideSoftBodyVertexIterator& points,
                                 uint count, int index) const override {
        CollideSoftBodyVerticesVsTriangles solver(transform, scale);
        for (auto p = points; p != points + count; ++p)
            if (p.GetInvMass() > 0) {
                solver.StartVertex(p);
                visit(
                    [&](const AABox& b) {
                        return b.Scaled(scale).GetSqDistanceTo(solver.mLocalPosition) <= solver.mClosestDistanceSq;
                    },
                    [&](uint, Vec3Arg a, Vec3Arg b, Vec3Arg c) {
                        solver.ProcessTriangle(a, b, c);
                        return true;
                    });
                solver.FinishVertex(p, index);
            }
    }
    struct Cursor {
        Mat44 transform;
        AABox bounds;
        uint next;
        bool flip;
    };
    void GetTrianglesStart(GetTrianglesContext& ctx, const AABox& bounds, Vec3Arg pos, QuatArg rotation,
                           Vec3Arg scale) const override {
        static_assert(sizeof(Cursor) <= sizeof(ctx));
        new (ctx.mData) Cursor{Mat44::sRotationTranslation(rotation, pos).PreScaled(scale), bounds, 0,
                               ScaleHelpers::IsInsideOut(scale)};
    }
    int GetTrianglesNext(GetTrianglesContext& ctx, int limit, Float3* out,
                         const PhysicsMaterial** materials) const override {
        auto& cursor = *std::launder(reinterpret_cast<Cursor*>(ctx.mData));
        int count = 0;
        while (cursor.next < faces.size() && count < limit) {
            const auto& v = faces[cursor.next++].index;
            const auto a = cursor.transform * point(v[0]), b = cursor.transform * point(v[1]),
                       c = cursor.transform * point(v[2]);
            auto box = AABox::sFromTwoPoints(a, b);
            box.Encapsulate(c);
            if (!box.Overlaps(cursor.bounds))
                continue;
            a.StoreFloat3(out++);
            (cursor.flip ? c : b).StoreFloat3(out++);
            (cursor.flip ? b : c).StoreFloat3(out++);
            if (materials)
                materials[count] = PhysicsMaterial::sDefault;
            ++count;
        }
        return count;
    }

    // Evaluate the joined edge with current normals on both sides, even across leaves.
    uint8 edges(uint j) const {
        const auto& f = faces[j];
        uint8 mask = 0;
        for (uint k = 0; k < 3; ++k) {
            const uint other = f.neighbour[k];
            if (other == none || ActiveEdges::IsEdgeActive(f.normal, faces[other].normal,
                                                           point(f.index[(k + 1) % 3]) - point(f.index[k]), 0.996195f))
                mask |= uint8(1 << k);
        }
        return mask;
    }

    template <class Solver, class Convex>
    static void collide(const Shape* a, const Shape* b, Vec3Arg sa, Vec3Arg sb, Mat44Arg ta, Mat44Arg tb,
                        const SubShapeIDCreator& ia, const SubShapeIDCreator& ib, const CollideShapeSettings& settings,
                        CollideShapeCollector& hits, const ShapeFilter&) {
        const auto& mesh = *static_cast<const RefitMesh*>(b);
        Solver solver(static_cast<const Convex*>(a), sa, sb, ta, tb, ia.GetID(), settings, hits);
        AABox bounds = a->GetLocalBounds().Scaled(sa);
        bounds.ExpandBy(Vec3::sReplicate(settings.mMaxSeparationDistance));
        bounds = bounds.Transformed(tb.InversedRotationTranslation() * ta);
        mesh.visit([&](const AABox& box) { return bounds.Overlaps(box.Scaled(sb)); },
                   [&](uint j, Vec3Arg p, Vec3Arg q, Vec3Arg r) {
                       solver.Collide(p, q, r, mesh.edges(j), ib.PushID(j, mesh.bits).GetID());
                       return !hits.ShouldEarlyOut();
                   });
    }
    template <class Solver>
    static void cast(const ShapeCast& cast, const ShapeCastSettings& settings, const Shape* b, Vec3Arg scale,
                     const ShapeFilter&, Mat44Arg transform, const SubShapeIDCreator& ia, const SubShapeIDCreator& ib,
                     CastShapeCollector& hits) {
        const auto& mesh = *static_cast<const RefitMesh*>(b);
        Solver solver(cast, settings, scale, transform, ia, hits);
        const auto center = cast.mShapeWorldBounds.GetCenter(),
                   extent = cast.mShapeWorldBounds.GetExtent() + Vec3::sReplicate(settings.mExtraConvexRadius);
        const RayInvDirection inv(cast.mDirection);
        mesh.visit(
            [&](const AABox& box) {
                auto expanded = box.Scaled(scale);
                expanded.ExpandBy(extent);
                return RayAABoxHits(center, inv, expanded.mMin, expanded.mMax, hits.GetPositiveEarlyOutFraction());
            },
            [&](uint j, Vec3Arg p, Vec3Arg q, Vec3Arg r) {
                solver.Cast(p, q, r, mesh.edges(j), ib.PushID(j, mesh.bits).GetID());
                return !hits.ShouldEarlyOut();
            });
    }

private:
    struct Travel {
        Float3 from, to;
    };
    std::vector<Travel> path;
    struct MotionRun {
        uint first, end, offset;
    };
    std::vector<MotionRun> moving;
    float rate = 0;
    AABox motionBounds;
    Vec3 origin;
    uint bits;
    VertexList vertices;
    std::vector<Face> faces;
    std::vector<Node> nodes;
    std::vector<uint> offsets, links;
    std::vector<uint8> dirty;

    void buildLinks() {
        // Group incident faces by vertex in leaf order. Reuse the same rows for compact vertex-to-leaf links.
        offsets.resize(vertices.size() + 1);
        for (const auto& f : faces)
            for (uint v : f.index) ++offsets[v + 1];
        std::partial_sum(offsets.begin(), offsets.end(), offsets.begin());
        links.resize(offsets.back());
        auto next = offsets;
        std::vector<uint> leaf(faces.size());
        for (uint i = 0; i < nodes.size(); ++i) {
            const Node& n = nodes[i];
            for (uint j = n.first; j < n.first + n.count; ++j) {
                leaf[j] = i;
                for (uint v : faces[j].index) links[next[v]++] = j;
            }
        }

        struct Side {
            uint end, face, side;
        };
        std::vector<Side> sides;
        uint write = 0;
        for (uint v = 0; v < vertices.size(); ++v) {
            const uint begin = offsets[v];
            offsets[v] = write;
            uint last = none;
            sides.clear();
            for (uint i = begin; i < offsets[v + 1]; ++i) {
                const uint j = links[i];
                if (last != leaf[j]) {
                    last = leaf[j];
                    links[write++] = last;
                }
                // Process each undirected edge only at its lower endpoint, independent of winding.
                const auto& t = faces[j].index;
                const uint k = t[0] == v ? 0 : t[1] == v ? 1 : 2;
                const uint a = (k + 1) % 3, b = (k + 2) % 3;
                if (t[a] > v)
                    sides.push_back({t[a], j, k});
                if (t[b] > v)
                    sides.push_back({t[b], j, b});
            }
            std::sort(sides.begin(), sides.end(), [](const Side& a, const Side& b) { return a.end < b.end; });
            for (size_t i = 0; i < sides.size();) {
                const auto& a = sides[i];
                size_t end = i + 1;
                while (end < sides.size() && sides[end].end == a.end) ++end;
                // Boundary and non-manifold edges remain exposed on every face.
                if (end - i == 2) {
                    const auto& b = sides[i + 1];
                    faces[a.face].neighbour[a.side] = b.face;
                    faces[b.face].neighbour[b.side] = a.face;
                }
                i = end;
            }
        }
        offsets.back() = write;
        links.resize(write);
        links.shrink_to_fit();
    }
};
}  // namespace

void registerRefitMesh() {
    using D = JPH::CollisionDispatch;
    for (auto type : JPH::sConvexSubShapeTypes) {
        D::sRegisterCollideShape(type, subtype, RefitMesh::collide<CollideConvexVsTriangles, ConvexShape>);
        D::sRegisterCastShape(type, subtype, RefitMesh::cast<CastConvexVsTriangles>);
        D::sRegisterCollideShape(subtype, type, D::sReversedCollideShape);
        D::sRegisterCastShape(subtype, type, D::sReversedCastShape);
    }
    D::sRegisterCollideShape(EShapeSubType::Sphere, subtype, RefitMesh::collide<CollideSphereVsTriangles, SphereShape>);
    D::sRegisterCastShape(EShapeSubType::Sphere, subtype, RefitMesh::cast<CastSphereVsTriangles>);
}

Result<ShapeRefC> createRefitMesh(VertexList vertices, IndexedTriangleList triangles, Vec3Arg offset) {
    if (!std::isfinite(offset.LengthSq()))
        return makeError(err::PHYSICS_1, "refitMesh: expected a finite shapeOffset in metres");
    for (const auto& p : vertices)
        if (!std::isfinite(p.x) || !std::isfinite(p.y) || !std::isfinite(p.z))
            return makeError(err::PHYSICS_1, "refitMesh: expected finite XYZ positions in metres");
    for (uint i = 0; i < triangles.size(); ++i) {
        auto& t = triangles[i];
        t.mUserData = i;
        const auto* v = t.mIdx;
        const Vec3 a(vertices[v[0]]), b(vertices[v[1]]), c(vertices[v[2]]);
        if (!validNormal((b - a).Cross(c - a)))
            return makeError(err::PHYSICS_1,
                             std::format("refitMesh: triangle {} is degenerate or overflows float32", i));
    }
    return ShapeRefC(new RefitMesh(std::move(vertices), triangles, offset));
}

Result<MeshUpdate> updateRefitMesh(const Shape& shape, const std::vector<float>& positions, int32_t first,
                                   uint32_t steps, AABox& affected) {
    if (shape.GetSubType() != subtype)
        return makeError(err::PHYSICS_1, std::format("{} needs a static refitMesh created by Physics.addBody",
                                                     steps ? "moveMesh" : "updateMesh"));
    // The world never shares this mutable shape between bodies. Jolt exposes a const shape handle for queries.
    return const_cast<RefitMesh&>(static_cast<const RefitMesh&>(shape)).update(positions, first, steps, affected);
}

void advanceRefitMesh(const Shape& shape, uint32_t sample, uint32_t steps, float inverseDt) {
    const_cast<RefitMesh&>(static_cast<const RefitMesh&>(shape)).advance(sample, steps, inverseDt);
}
void finishRefitMesh(const Shape& shape) {
    const_cast<RefitMesh&>(static_cast<const RefitMesh&>(shape)).finish();
}
Vec3 refitMeshVelocity(const Shape& shape, SubShapeID id, Vec3Arg point) {
    return shape.GetSubType() == subtype ? static_cast<const RefitMesh&>(shape).velocity(id, point) : Vec3::sZero();
}
int32_t sourceTriangle(const Shape& shape, SubShapeID id) {
    return shape.GetSubType() == subtype ? static_cast<const RefitMesh&>(shape).source(id) : -1;
}
}  // namespace nova::physics
