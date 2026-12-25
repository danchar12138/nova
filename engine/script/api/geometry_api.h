#pragma once

#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::script::api {

// @fn
/// Reduce consecutive float32 XYZ triples to float64 [minX,minY,minZ,maxX,maxY,maxZ] per block.
/// The final block may be short. Output must contain exactly six doubles per block and not alias input.
Result<void> geometryBlockBounds(std::span<const uint8_t> positions, uint32_t blockSize, std::span<uint8_t> out);

// @fn
/// Stable Morton permutation of float32 XYZ triangle centroids. Use packed float32 XYZ and uint32
/// indices (empty for triangle soup). Writes one uint32 source ID per triangle without changing the inputs.
Result<void> geometryTriangleOrder(std::span<const uint8_t> positions, std::span<const uint8_t> indices,
                                   std::span<uint8_t> out);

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
