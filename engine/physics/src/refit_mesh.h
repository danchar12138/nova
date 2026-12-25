#pragma once

#include <Jolt/Jolt.h>

#include <Jolt/Physics/Collision/Shape/ScaleHelpers.h>
#include <Jolt/Physics/Collision/Shape/Shape.h>

#include "nova/physics/physics.h"

namespace nova::physics {
void registerRefitMesh();
Result<JPH::ShapeRefC> createRefitMesh(JPH::VertexList vertices, JPH::IndexedTriangleList triangles,
                                       JPH::Vec3Arg offset);
Result<MeshUpdate> updateRefitMesh(const JPH::Shape& shape, const std::vector<float>& positions, int32_t first,
                                   JPH::AABox& affected);
int32_t sourceTriangle(const JPH::Shape& shape, JPH::SubShapeID face);
}  // namespace nova::physics
