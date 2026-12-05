#include <doctest/doctest.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>

#include "nova/asset/cook.h"

using namespace nova;
namespace fs = std::filesystem;

namespace {
bool hasFinding(const asset::CookReport& r, const std::string& code) {
    return std::any_of(r.findings.begin(), r.findings.end(), [&](const asset::CookFinding& f) { return f.code == code; });
}

// One triangle `size` meters wide with the given material values.
fs::path writeTriangle(const fs::path& dir, float size, const std::string& material) {
    fs::create_directories(dir);
    float positions[9] = {0, 0, 0, size, 0, 0, 0, size, 0};
    std::ofstream bin(dir / "tri.bin", std::ios::binary);
    bin.write(reinterpret_cast<const char*>(positions), sizeof(positions));
    bin.close();
    const std::string json =
        R"({"asset":{"version":"2.0"},"scene":0,"scenes":[{"nodes":[0]}],"nodes":[{"mesh":0}],)"
        R"("meshes":[{"primitives":[{"attributes":{"POSITION":0},"material":0}]}],)" + material +
        R"(,"accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3","min":[0,0,0],"max":[)" + std::to_string(size) + "," + std::to_string(size) +
        R"(,0]}],"bufferViews":[{"buffer":0,"byteLength":36}],"buffers":[{"uri":"tri.bin","byteLength":36}]})";
    std::ofstream(dir / "tri.gltf") << json;
    return dir / "tri.gltf";
}
}  // namespace

TEST_CASE("cook validation reports a wrong scale and implausible PBR values (P4-9)") {
    const fs::path dir = fs::temp_directory_path() / "nova-asset-tests-bad";
    fs::remove_all(dir);
    const fs::path source = writeTriangle(
        dir, 5000.0f, R"("materials":[{"pbrMetallicRoughness":{"baseColorFactor":[0,0,0,1],"metallicFactor":0.5,"roughnessFactor":0}}])");
    auto report = asset::cookGltf(source, dir / "out.nbake");
    REQUIRE(report.ok());
    CHECK(hasFinding(report.value(), "scale-large"));
    CHECK(hasFinding(report.value(), "base-color-dark"));
    CHECK(hasFinding(report.value(), "metalness-intermediate"));
    CHECK(hasFinding(report.value(), "roughness-zero"));
    fs::remove_all(dir);
}

TEST_CASE("cook validation stays quiet for a sane asset") {
    const fs::path dir = fs::temp_directory_path() / "nova-asset-tests-good";
    fs::remove_all(dir);
    const fs::path source = writeTriangle(
        dir, 2.0f, R"("materials":[{"pbrMetallicRoughness":{"baseColorFactor":[0.5,0.4,0.3,1],"metallicFactor":0,"roughnessFactor":0.6}}])");
    auto report = asset::cookGltf(source, dir / "out.nbake");
    REQUIRE(report.ok());
    CHECK(report.value().findings.empty());
    CHECK(asset::hashSourceFiles(source, {}) == asset::hashSourceFiles(source, {}));
    fs::remove_all(dir);
}
