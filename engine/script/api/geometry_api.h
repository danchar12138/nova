#pragma once

#include <cstdint>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::script::api {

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
