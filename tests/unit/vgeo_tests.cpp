#include <doctest/doctest.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <initializer_list>
#include <limits>
#include <set>

#include "nova/asset/vgeo.h"

using namespace nova;
using namespace nova::asset;

namespace {
float dist(const float* a, const float* b) {
    return std::sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]) + (a[2] - b[2]) * (a[2] - b[2]));
}

VgSource testGrid(uint32_t n, uint32_t frequency) {
    VgSource mesh;
    const float f = static_cast<float>(frequency);
    for (uint32_t j = 0; j <= n; ++j) {
        for (uint32_t i = 0; i <= n; ++i) {
            const float u = static_cast<float>(i) / static_cast<float>(n),
                        v = static_cast<float>(j) / static_cast<float>(n);
            mesh.positions.insert(mesh.positions.end(),
                                  {2 * u - 1, 0.1f * std::sin(f * u) * std::cos(f * v), 2 * v - 1});
            mesh.uvs.insert(mesh.uvs.end(), {u, v});
            if (i < n && j < n) {
                const uint32_t a = j * (n + 1) + i, b = a + n + 1;
                mesh.indices.insert(mesh.indices.end(), {a, b, a + 1, a + 1, b, b + 1});
            }
        }
    }
    return mesh;
}
}  // namespace

TEST_CASE("virtual geometry: the cluster DAG is a consistent LOD hierarchy") {
    for (uint32_t frequency : {1u, 3u, 7u}) {
        auto built = buildVgMesh(testGrid(174, frequency));
        REQUIRE(built.ok());
        const VgBuiltMesh& m = built.value();
        CAPTURE(frequency);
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

TEST_CASE("virtual geometry: all protected descendants are reachable with only the coverage pages") {
    auto mesh = testGrid(128, 7);
    mesh.attributeMask = kVgColor;
    for (size_t i = 0; i < mesh.positions.size(); i += 3) {
        const auto alpha = std::cos(mesh.positions[i] * 20) * std::cos(mesh.positions[i + 2] * 20) > 0 ? 1.f : 0.f;
        mesh.attributes.insert(mesh.attributes.end(), {1.f, 1.f, 1.f, alpha});
    }
    auto built = buildVgMesh(mesh);
    REQUIRE(built.ok());
    const auto& m = built.value();
    REQUIRE(m.mesh.coveragePages > 0);
    CHECK(m.mesh.coverageOffset + m.mesh.coveragePages <= m.mesh.pageCount);
    std::vector<uint32_t> todo = {m.mesh.rootCluster};
    std::set<uint32_t> visited;
    while (!todo.empty()) {
        const uint32_t id = todo.back();
        todo.pop_back();
        REQUIRE(visited.insert(id).second);
        const auto& c = m.clusters[id];
        const uint32_t flags = c.counts >> 16;
        if ((flags & kVgFlagRelaxed) == 0) {
            CHECK(c.page >= m.mesh.coverageOffset);
            CHECK(c.page < m.mesh.coverageOffset + m.mesh.coveragePages);
        }
        if (flags & kVgFlagFirstOutput) {
            for (uint32_t i = 0; i < c.childCount; ++i) {
                const uint32_t child = m.children[c.childStart + i];
                if (flags & kVgFlagRelaxed)
                    todo.push_back(child);
                else
                    CHECK((m.clusters[child].counts >> 16 & kVgFlagRelaxed) == 0);
            }
        }
    }
    CHECK(visited.size() > 1);
}

TEST_CASE("virtual geometry: containers round-trip through a file") {
    const auto path = std::filesystem::temp_directory_path() / "nova-vgeo-test.nvg";
    {
        VgWriter w(path, false);
        for (uint32_t s = 0; s < 3; ++s) {
            auto built = buildVgMesh(testGrid(100, s + 1));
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
    auto source = testGrid(40, 3);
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

TEST_CASE("virtual geometry: UV binary16 rounding carries and uses ties to even") {
    struct Sample { float value; uint16_t expected; };
    // The half-precision ulp at 1 is 2^-10. Half subnormals are multiples of 2^-24.
    for (const auto& [value, expected] : std::initializer_list<Sample>{
             {0.0f, 0x0000}, {-0.0f, 0x8000}, {1.0f, 0x3c00}, {1.9999f, 0x4000}, {-1.9999f, 0xc000},
             {7.9999f, 0x4800}, {1.0f + 0x1p-11f, 0x3c00}, {1.0f + 3 * 0x1p-11f, 0x3c02},
             {0x1p-25f, 0x0000}, {3 * 0x1p-25f, 0x0002}, {5 * 0x1p-25f, 0x0002},
             {0x1p-14f - 0x1p-25f, 0x0400}, {65504.0f, 0x7bff}}) {
        CAPTURE(value);
        VgSource source;
        source.positions = {0, 0, 0, 1, 0, 0, 0, 1, 0};
        source.indices = {0, 1, 2};
        source.uvs.assign(6, value);
        const auto built = buildVgMesh(source);
        REQUIRE(built.ok());
        const auto& mesh = built.value();
        const auto& root = mesh.clusters[mesh.mesh.rootCluster];
        const auto& page = mesh.pages[root.page];
        REQUIRE(page.size() >= root.offset + 3 * kVgVertexBytes);
        for (unsigned i = 0; i < 3; ++i) {
            uint16_t uv[2];
            std::memcpy(uv, page.data() + root.offset + i * kVgVertexBytes + 16, sizeof(uv));
            CHECK(uv[0] == expected);
            CHECK(uv[1] == expected);
        }
    }
}

TEST_CASE("virtual geometry: reject incomplete streams and unrepresentable UV input") {
    VgSource source;
    source.positions = {0, 0, 0, 1, 0, 0, 0, 1, 0};
    source.indices = {0, 1, 2};
    source.uvs = {0, 1};
    CHECK_FALSE(buildVgMesh(source).ok());
    source.uvs.resize(6);
    for (float value : {65505.0f, -65505.0f, std::numeric_limits<float>::infinity(), std::numeric_limits<float>::quiet_NaN()}) {
        source.uvs[3] = value;
        CHECK_FALSE(buildVgMesh(source).ok());
    }
    source.uvs[3] = -65504.0f;
    source.normals = {1, 0, 0};
    CHECK_FALSE(buildVgMesh(source).ok());
    source.normals.clear();
    source.positions.push_back(1.0f);
    CHECK_FALSE(buildVgMesh(source).ok());
    source.positions.pop_back();
    CHECK(buildVgMesh(source).ok());
}

TEST_CASE("virtual geometry: optional vertex streams follow the selected vertex at every level") {
    auto mesh = testGrid(90, 3);
    mesh.attributeMask = kVgUv1 | kVgColor | kVgTangent;
    for (size_t i = 0; i < mesh.positions.size(); i += 3) {
        const float x = mesh.positions[i], z = mesh.positions[i + 2];
        mesh.attributes.insert(mesh.attributes.end(), {z, x, 0.25f, x, 1, 1, 0, 1, z, -1});
    }
    const auto built = buildVgMesh(mesh);
    REQUIRE(built.ok());
    const auto& data = built.value();
    REQUIRE(data.mesh.levels > 1);
    REQUIRE(data.pages.size() > 1);
    bool match = true;
    for (const auto& cluster : data.clusters) {
        const auto& page = data.pages.at(cluster.page);
        const uint32_t vertices = (cluster.counts >> 8) & 255u, triangles = cluster.counts & 255u;
        const size_t start = cluster.offset + kVgVertexBytes * vertices + ((3u * triangles + 3u) & ~3u);
        if (page.size() > kVgPageBytes || cluster.attributes != 7 || start + vertices * 40 > page.size()) {
            match = false;
            break;
        }
        for (uint32_t i = 0; i < vertices; ++i) {
            float pos[3];
            std::memcpy(pos, page.data() + cluster.offset + kVgVertexBytes * i, sizeof(pos));
            const float expected[] = {pos[2], pos[0], 0.25f, pos[0], 1, 1, 0, 1, pos[2], -1};
            if (std::memcmp(expected, page.data() + start + i * sizeof(expected), sizeof(expected)) != 0) match = false;
        }
    }
    CHECK(match);
    mesh.attributes[0] = std::numeric_limits<float>::quiet_NaN();
    CHECK_FALSE(buildVgMesh(mesh).ok());
    mesh.attributes[0] = 0;
    mesh.attributes.pop_back();
    CHECK_FALSE(buildVgMesh(mesh).ok());
    mesh.attributeMask = 8;
    mesh.attributes.clear();
    CHECK_FALSE(buildVgMesh(mesh).ok());
}
