#include "../api/geometry_api.h"

#include <manifold/manifold.h>

#include <algorithm>
#include <limits>
#include <string>

#include "nova/core/error_codes.h"

namespace nova::script::api {
namespace {

Result<manifold::Manifold> inputMesh(const std::vector<double>& positions, const std::vector<uint32_t>& indices,
                                     const std::vector<uint32_t>& faceIds, uint32_t originalId) {
    if (positions.empty() && indices.empty() && faceIds.empty())
        return manifold::Manifold{};
    if (positions.empty() || positions.size() % 3 != 0 || indices.empty() || indices.size() % 3 != 0 ||
        faceIds.size() != indices.size() / 3)
        return makeError(err::GEOMETRY_1,
                         "boolean input needs XYZ vertices, triangle indices and one face id per triangle");
    if (positions.size() / 3 > std::numeric_limits<uint32_t>::max())
        return makeError(err::GEOMETRY_1, "boolean input has too many vertices");
    manifold::MeshGL64 mesh;
    mesh.vertProperties = positions;
    mesh.triVerts.assign(indices.begin(), indices.end());
    mesh.faceID.assign(faceIds.begin(), faceIds.end());
    mesh.runIndex = {0, static_cast<uint64_t>(indices.size())};
    mesh.runOriginalID = {originalId};
    for (uint32_t index : indices)
        if (index >= positions.size() / 3)
            return makeError(err::GEOMETRY_1, "boolean input index is outside the vertex array");
    manifold::Manifold result(mesh);
    if (result.Status() != manifold::Manifold::Error::NoError)
        return makeError(err::GEOMETRY_1, "boolean input is not a valid closed manifold (Manifold status " +
                                              std::to_string(static_cast<int>(result.Status())) + ")");
    return result;
}

}  // namespace

Result<GeometryBooleanData> geometryBoolean(const std::vector<double>& firstPositions,
                                            const std::vector<uint32_t>& firstIndices,
                                            const std::vector<uint32_t>& firstFaceIds,
                                            const std::vector<double>& secondPositions,
                                            const std::vector<uint32_t>& secondIndices,
                                            const std::vector<uint32_t>& secondFaceIds, const std::string& operation) {
    manifold::OpType op;
    if (operation == "union")
        op = manifold::OpType::Add;
    else if (operation == "subtract")
        op = manifold::OpType::Subtract;
    else if (operation == "intersect")
        op = manifold::OpType::Intersect;
    else
        return makeError(err::GEOMETRY_1, "boolean operation must be union, subtract or intersect");

    const uint32_t ids = manifold::Manifold::ReserveIDs(2);
    auto first = inputMesh(firstPositions, firstIndices, firstFaceIds, ids);
    if (!first)
        return first.error();
    auto second = inputMesh(secondPositions, secondIndices, secondFaceIds, ids + 1);
    if (!second)
        return second.error();
    const manifold::Manifold result = first.value().Boolean(second.value(), op);
    if (result.Status() != manifold::Manifold::Error::NoError)
        return makeError(err::GEOMETRY_2,
                         "manifold Boolean failed (status " + std::to_string(static_cast<int>(result.Status())) + ")");

    if (result.IsEmpty())
        return GeometryBooleanData{};
    const auto mesh = result.GetMeshGL64();
    GeometryBooleanData out;
    out.positions = mesh.vertProperties;
    out.indices.reserve(mesh.triVerts.size());
    for (uint64_t index : mesh.triVerts) {
        if (index > std::numeric_limits<uint32_t>::max())
            return makeError(err::GEOMETRY_2, "Boolean output exceeds Nova index capacity");
        out.indices.push_back(static_cast<uint32_t>(index));
    }
    out.volume = result.Volume();
    out.sourceMeshes.reserve(mesh.triVerts.size() / 3);
    out.sourceFaces.reserve(mesh.faceID.size());
    for (uint64_t face : mesh.faceID) {
        if (face > std::numeric_limits<uint32_t>::max())
            return makeError(err::GEOMETRY_2, "Boolean source face exceeds Nova index capacity");
        out.sourceFaces.push_back(static_cast<uint32_t>(face));
    }
    if (out.sourceFaces.size() != mesh.triVerts.size() / 3 || mesh.runIndex.size() != mesh.runOriginalID.size() + 1)
        return makeError(err::GEOMETRY_2, "manifold Boolean did not return complete source-face provenance");
    for (size_t run = 0; run < mesh.runOriginalID.size(); ++run) {
        const uint32_t original = mesh.runOriginalID[run];
        if (original != ids && original != ids + 1)
            return makeError(err::GEOMETRY_2, "manifold Boolean returned an unknown source mesh id");
        out.sourceMeshes.insert(out.sourceMeshes.end(), (mesh.runIndex[run + 1] - mesh.runIndex[run]) / 3,
                                original - ids);
    }
    if (out.sourceMeshes.size() != out.sourceFaces.size())
        return makeError(err::GEOMETRY_2, "manifold Boolean returned incomplete source mesh runs");
    return out;
}

}  // namespace nova::script::api
