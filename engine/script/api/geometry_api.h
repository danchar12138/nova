#pragma once

#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::script::api {

// @fn
/// Compare distinct, equal-sized byte streams in whole items. Copy changed runs and return sorted
/// pairs of first and exclusive end item. Gaps shorter than 16 items can be included.
Result<std::vector<uint32_t>> geometryCopyChanged(std::span<const uint8_t> source, std::span<uint8_t> target,
                                                  uint32_t stride);

// @fn
/// Compare and refresh an equal-sized, distinct uint32 index stream. Returns true if connectivity changed.
Result<bool> geometryUpdateIndices(std::span<const uint8_t> submitted, std::span<uint8_t> previous);

// @fn
/// Split 64-byte GPU or baked vertices into non-overlapping float32 channels (3,3,2,2,4,4 components).
/// Pass zero color bytes to skip RGBA16F expansion. Returns true if any tangent component is nonzero.
Result<bool> geometryUnpackVertices(std::span<const uint8_t> packed, std::span<uint8_t> position,
                                    std::span<uint8_t> normal, std::span<uint8_t> uv, std::span<uint8_t> uv1,
                                    std::span<uint8_t> tangent, std::span<uint8_t> color);

// @fn
/// Decode the same non-overlapping streams as geometryUnpackVertices, updating only changed ranges.
/// Returns a tangent presence flag then sorted triples (zero-based output argument after packed, first,
/// exclusive end) in vertex items. Raw bits are compared. Gaps shorter than 16 items can be included.
Result<std::vector<uint32_t>> geometryUpdateVertices(std::span<const uint8_t> packed, std::span<uint8_t> position,
                                                     std::span<uint8_t> normal, std::span<uint8_t> uv,
                                                     std::span<uint8_t> uv1, std::span<uint8_t> tangent,
                                                     std::span<uint8_t> color);

// @fn
/// Reduce consecutive float32 XYZ triples to float64 [minX,minY,minZ,maxX,maxY,maxZ] per block.
/// The final block may be short. Output must contain exactly six doubles per block and not alias input.
Result<void> geometryBlockBounds(std::span<const uint8_t> positions, uint32_t blockSize, std::span<uint8_t> out);

// @fn
/// Stable Morton permutation of float32 XYZ triangle centroids. Use packed float32 XYZ and uint32
/// indices (empty for triangle soup). Writes one uint32 source ID per triangle without changing the inputs.
Result<void> geometryTriangleOrder(std::span<const uint8_t> positions, std::span<const uint8_t> indices,
                                   std::span<uint8_t> out);

// @fn
/// Morton keys for one triangle batch in a shared float32 [minX,minY,minZ,maxX,maxY,maxZ] domain.
/// Same input layout as geometryTriangleOrder. Validates referenced vertices, clamps outside the domain.
/// One uint32 per triangle. Stable ascending order across all batches reproduces the full permutation
/// when the domain is the full vertex bounds.
Result<void> geometryTriangleKeys(std::span<const uint8_t> positions, std::span<const uint8_t> indices,
                                  std::span<const uint8_t> domain, std::span<uint8_t> out);

// @struct
struct GeometryBooleanData {
    std::vector<double> positions;       // XYZ triples in metres
    std::vector<uint32_t> indices;       // triangle indices
    std::vector<uint32_t> sourceMeshes;  // 0 for the first input, 1 for the second input
    std::vector<uint32_t> sourceFaces;   // source face id for each output triangle
    double volume = 0;                   // cubic metres
};

// @fn
/// Combines two closed triangle meshes using a manifold Boolean. `positions` contains XYZ triples in metres,
/// `indices` contains triangles, and `faceIds` has one source face ID per triangle. `operation` is `union`,
/// `subtract` or `intersect`. Use three empty arrays for an empty solid on either side. Positions stay
/// double precision. Returns triangle provenance for source-face material assignment.
Result<GeometryBooleanData> geometryBoolean(const std::vector<double>& firstPositions,
                                            const std::vector<uint32_t>& firstIndices,
                                            const std::vector<uint32_t>& firstFaceIds,
                                            const std::vector<double>& secondPositions,
                                            const std::vector<uint32_t>& secondIndices,
                                            const std::vector<uint32_t>& secondFaceIds, const std::string& operation);

}  // namespace nova::script::api
