#include <doctest/doctest.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <set>

#include "nova/asset/vgeo.h"

using namespace nova;
using namespace nova::asset;

namespace {
float dist(const float* a, const float* b) {
    return std::sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]) + (a[2] - b[2]) * (a[2] - b[2]));
}
}  // namespace

TEST_CASE("virtual geometry: the cluster DAG is a consistent LOD hierarchy (P8)") {
    for (const char* kind : {"rock", "knot", "terrain"}) {
        auto src = makeProceduralMesh(kind, 7, 60000);
        REQUIRE(src.ok());
        auto built = buildVgMesh(src.value());
        REQUIRE(built.ok());
        const VgBuiltMesh& m = built.value();
        CAPTURE(kind);
        CHECK(m.mesh.levels >= 4);
        CHECK(m.mesh.triangles >= 50000);
        // One root; every other cluster was consumed by a group whose output includes the cluster's parent.
        const VgCluster& root = m.clusters[m.mesh.rootCluster];
        CHECK(root.lodError > 0);
        size_t leafTriangles = 0;
        std::set<uint32_t> seen;
        for (size_t i = 0; i < m.clusters.size(); ++i) {
            const VgCluster& c = m.clusters[i];
            const uint32_t tris = c.counts & 0xff, verts = (c.counts >> 8) & 0xff, flags = c.counts >> 16;
            CHECK(tris >= 1);
            CHECK(tris <= kVgClusterTriangles);
            CHECK(verts <= kVgClusterVertices);
            CHECK(c.page < m.pages.size());
            if (flags & kVgFlagLeaf) {
                leafTriangles += tris;
                CHECK(c.lodError == 0);
                CHECK(c.childCount == 0);
            } else {
                CHECK(c.childCount >= 1);
                for (uint32_t k = 0; k < c.childCount; ++k) {
                    const VgCluster& child = m.clusters[m.children[c.childStart + k]];
                    // Errors never decrease and the sphere grows from child to parent.
                    CHECK(child.lodError <= c.lodError);
                    CHECK(dist(child.lodSphere, c.lodSphere) + child.lodSphere[3] <= c.lodSphere[3] * 1.001f + 1e-4f);
                    CHECK(dist(child.bounds, c.lodSphere) + child.bounds[3] <= c.lodSphere[3] * 1.001f + 1e-4f);
                    // The inputs of one group share a page (a group is refined when one page is resident).
                    CHECK(child.page == m.clusters[m.children[c.childStart]].page);
                }
            }
        }
        // The leaves are the original surface (the builder re-splits it into clusters without losing triangles).
        CHECK(leafTriangles == m.mesh.triangles);
        for (const auto& p : m.pages) CHECK(p.size() <= kVgPageBytes);
    }
}

TEST_CASE("virtual geometry: containers round-trip through a file") {
    const auto path = std::filesystem::temp_directory_path() / "nova-vgeo-test.nvg";
    {
        VgWriter w(path, false);
        for (uint32_t s = 0; s < 3; ++s) {
            auto src = makeProceduralMesh("rock", s, 20000);
            REQUIRE(src.ok());
            auto built = buildVgMesh(src.value());
            REQUIRE(built.ok());
            auto idx = w.add(built.takeValue());
            REQUIRE(idx.ok());
            CHECK(idx.value() == s);
        }
        REQUIRE(w.finish().ok());
    }
    auto c = VgContainer::open(path);
    REQUIRE(c.ok());
    CHECK(c.value()->meshes().size() == 3);
    CHECK(c.value()->triangles() >= 3 * 18000);
    CHECK(c.value()->meshes()[2].clusterStart == c.value()->meshes()[0].clusterCount + c.value()->meshes()[1].clusterCount);
    std::vector<uint8_t> page(kVgPageBytes);
    REQUIRE(c.value()->readPage(c.value()->meshes()[1].pageStart, page.data()).ok());
    // The root cluster's data starts in the first page of its mesh: its first vertex is a finite position.
    const VgCluster& root = c.value()->clusters()[c.value()->meshes()[1].rootCluster];
    float px;
    std::memcpy(&px, page.data() + root.offset, 4);
    CHECK(std::isfinite(px));
    std::filesystem::remove(path);
}

TEST_CASE("virtual geometry: proxy compaction reports each original vertex") {
    auto generated = makeProceduralMesh("knot", 113, 3000);
    REQUIRE(generated.ok());
    VgSource& source = generated.value();
    source.normals.resize(source.positions.size());
    for (size_t i = 0; i < source.normals.size(); ++i) source.normals[i] = static_cast<float>(i % 7) / 7.0f;
    for (uint32_t target : {1u, 120u, 10000u}) {
        std::vector<uint32_t> vertices = {~0u, ~0u};
        const VgSource coarse = simplifyForProxy(source, target, &vertices);
        REQUIRE(vertices.size() * 3 == coarse.positions.size());
        REQUIRE(coarse.normals.size() == coarse.positions.size());
        CHECK(coarse.indices.empty() == vertices.empty());
        bool matches = true;
        for (size_t i = 0; i < vertices.size(); ++i) {
            REQUIRE(vertices[i] < source.positions.size() / 3);
            for (size_t k = 0; k < 3; ++k) {
                matches = matches && coarse.positions[i * 3 + k] == source.positions[vertices[i] * 3 + k];
                matches = matches && coarse.normals[i * 3 + k] == source.normals[vertices[i] * 3 + k];
            }
        }
        CHECK(matches);
        CHECK(std::all_of(coarse.indices.begin(), coarse.indices.end(), [&](uint32_t i) { return i < vertices.size(); }));
        const VgSource legacy = simplifyForProxy(source, target);
        CHECK(legacy.positions == coarse.positions);
        CHECK(legacy.normals == coarse.normals);
        CHECK(legacy.indices == coarse.indices);
        if (target == 10000u) {
            for (size_t i = 0; i < coarse.indices.size(); ++i) CHECK(vertices[coarse.indices[i]] == source.indices[i]);
        }
    }
}