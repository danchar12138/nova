#include <doctest/doctest.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <nlohmann/json.hpp>
#include <string>

#include "nova/asset/bcn.h"
#include "nova/asset/cook.h"
#include "nova/asset/image.h"
#include "nova/asset/texture_cook.h"
#include "nova/core/tasks.h"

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

TEST_CASE("cook validation reports a wrong scale and implausible PBR values") {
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

TEST_CASE("cook maps the material layer extensions and reports the unsupported ones") {
    const fs::path dir = fs::temp_directory_path() / "nova-asset-tests-ext";
    fs::remove_all(dir);
    const fs::path source = writeTriangle(
        dir, 2.0f,
        R"("materials":[{"pbrMetallicRoughness":{"baseColorFactor":[0.5,0.4,0.3,1],"metallicFactor":0,"roughnessFactor":0.6},"extensions":{)"
        R"("KHR_materials_transmission":{"transmissionFactor":0.9},)"
        R"("KHR_materials_volume":{"thicknessFactor":0.25,"attenuationDistance":2.0,"attenuationColor":[0.5,0.6,0.7]},)"
        R"("KHR_materials_sheen":{"sheenColorFactor":[1,0.5,0.25],"sheenRoughnessFactor":0.3},)"
        R"("KHR_materials_dispersion":{"dispersion":0.5}}}],"extensionsUsed":["KHR_materials_transmission","KHR_draco_mesh_compression"])");
    asset::CookOptions options;
    options.scale = 2.0f;   // lengths of the volume scale like the geometry
    auto report = asset::cookGltf(source, dir / "out.nbake", options);
    REQUIRE(report.ok());
    CHECK(std::count_if(report.value().findings.begin(), report.value().findings.end(), [](const asset::CookFinding& f) { return f.code == "unsupported-extension"; }) == 1);

    std::string bytes;
    {
        std::ifstream in(dir / "out.nbake", std::ios::binary);
        bytes.assign((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    }
    uint32_t jsonBytes = 0;
    std::memcpy(&jsonBytes, bytes.data() + 4, 4);
    const auto header = nlohmann::json::parse(bytes.substr(12, jsonBytes));
    const auto& m = header["materials"][0];
    CHECK(m["transmission"]["factor"].get<double>() == doctest::Approx(0.9));
    CHECK(m["volume"]["thickness"].get<double>() == doctest::Approx(0.5));
    CHECK(m["volume"]["attenuationDistance"].get<double>() == doctest::Approx(4.0));
    CHECK(m["volume"]["attenuationColor"][2].get<double>() == doctest::Approx(0.7));
    CHECK(m["sheen"]["color"][1].get<double>() == doctest::Approx(0.5));
    CHECK(m["sheen"]["roughness"].get<double>() == doctest::Approx(0.3));
    CHECK_FALSE(m.contains("iridescence"));
    CHECK(m["dispersion"].get<double>() == doctest::Approx(0.5));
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

TEST_CASE("cached glTF preserves the report and rebuilds malformed local entries") {
    const auto dir = fs::temp_directory_path() / "nova-asset-tests-cache-report";
    fs::remove_all(dir);
    const auto source = writeTriangle(dir, 5000.0f, R"("materials":[{}])");
    auto load = [&] { return asset::cookGltfCached(source, dir / "cache"); };
    const auto first = load();
    REQUIRE(first.ok());
    CHECK_FALSE(first.value().cached);
    const auto path = first.value().path;
    const auto length = fs::file_size(path);
    const auto& original = first.value().report;
    REQUIRE(hasFinding(original, "scale-large"));
    auto check = [&](bool cached) {
        const auto result = load();
        REQUIRE(result.ok());
        CHECK(result.value().cached == cached);
        const auto& r = result.value().report;
        CHECK(r.findings.size() == original.findings.size());
        CHECK(hasFinding(r, "scale-large"));
        CHECK(r.boundsMax[0] == original.boundsMax[0]);
        CHECK(r.bytes == original.bytes);
        CHECK(r.triangles == original.triangles);
        CHECK(fs::file_size(path) == length);
    };
    check(true);
    fs::resize_file(path, length - 1);
    check(false);
    fs::resize_file(path, 7);
    check(false);
    std::fstream(path, std::ios::binary | std::ios::in | std::ios::out).seekp(12).put('!');
    check(false);
    check(true);
    fs::remove_all(dir);
}

// ---- block compression (BC7 / BC5 / BC4) ------------------------------------------------------------------------------------

namespace {
// A smooth colour field with an edge, a little noise and (optionally) varying alpha: stands in for an albedo map. Deterministic.
std::vector<uint8_t> testImage(uint32_t w, uint32_t h, bool alpha) {
    std::vector<uint8_t> px(size_t(w) * h * 4);
    uint32_t seed = 12345;
    auto noise = [&] { seed = seed * 1664525u + 1013904223u; return static_cast<int>((seed >> 24) % 7) - 3; };
    for (uint32_t y = 0; y < h; ++y) {
        for (uint32_t x = 0; x < w; ++x) {
            uint8_t* p = &px[(size_t(y) * w + x) * 4];
            const bool edge = (x * 3 + y * 2) % 41 < 17;
            const int r = 40 + int(x * 160 / std::max(1u, w)) + (edge ? 30 : 0);
            const int g = 200 - int(y * 140 / std::max(1u, h)) - (edge ? 50 : 0);
            const int b = 90 + int((x + y) * 80 / std::max(1u, w + h)) + (edge ? 60 : 0);
            p[0] = uint8_t(std::clamp(r + noise(), 0, 255));
            p[1] = uint8_t(std::clamp(g + noise(), 0, 255));
            p[2] = uint8_t(std::clamp(b + noise(), 0, 255));
            p[3] = alpha ? uint8_t(std::clamp(128 + int(x * 100 / std::max(1u, w)) - int(y * 60 / std::max(1u, h)), 0, 255)) : 255;
        }
    }
    return px;
}

double psnr(const std::vector<uint8_t>& a, const std::vector<uint8_t>& b, int channels) {
    double se = 0;
    for (size_t i = 0; i < a.size(); i += 4)
        for (int c = 0; c < channels; ++c) {
            const double d = double(a[i + size_t(c)]) - b[i + size_t(c)];
            se += d * d;
        }
    const double mse = se / (double(a.size() / 4) * channels);
    return mse < 1e-9 ? 99.0 : 10.0 * std::log10(255.0 * 255.0 / mse);
}
}  // namespace

TEST_CASE("BC7 round trip keeps the image within a PSNR floor, opaque and with alpha") {
    for (bool alpha : {false, true}) {
        const uint32_t w = 128, h = 64;
        const auto src = testImage(w, h, alpha);
        std::vector<uint8_t> blocks(asset::bcLevelBytes(asset::BcFormat::Bc7, w, h));
        asset::bcEncodeLevel(asset::BcFormat::Bc7, src.data(), w, h, blocks.data());
        std::vector<uint8_t> back(src.size());
        CHECK(asset::bcDecodeLevel(asset::BcFormat::Bc7, blocks.data(), w, h, back.data()));
        CHECK(psnr(src, back, 4) > 40.0);
        if (!alpha) {
            for (size_t i = 3; i < back.size(); i += 4) REQUIRE(back[i] == 255);   // opaque stays exactly opaque
        }
    }
}

TEST_CASE("BC7 encodes two-colour blocks and uncorrelated channels well (modes 1 and 5)") {
    const uint32_t w = 64, h = 64;
    std::vector<uint8_t> edges(size_t(w) * h * 4, 255), packed(size_t(w) * h * 4, 255);
    for (uint32_t y = 0; y < h; ++y)
        for (uint32_t x = 0; x < w; ++x) {
            uint8_t* e = &edges[(size_t(y) * w + x) * 4];
            const bool on = ((x + y / 2) % 9) < 4;   // diagonal stripes, two flat colours
            e[0] = on ? 220 : 20; e[1] = on ? 40 : 180; e[2] = on ? 60 : 200;
            uint8_t* p = &packed[(size_t(y) * w + x) * 4];   // occlusion / roughness / metalness style: three independent smooth channels
            p[0] = uint8_t(128 + 100 * std::sin(x * 0.2)); p[1] = uint8_t(128 + 100 * std::sin(y * 0.3 + 1)); p[2] = uint8_t(128 + 100 * std::cos(x * 0.1 + y * 0.15));
        }
    // two flat colours per block (mode 1) are near exact; three independent gradients per block are the hard case for BC7's single index line
    const double floors[2] = {45.0, 33.0};
    int k = 0;
    for (const auto* img : {&edges, &packed}) {
        std::vector<uint8_t> blocks(asset::bcLevelBytes(asset::BcFormat::Bc7, w, h)), back(img->size());
        asset::bcEncodeLevel(asset::BcFormat::Bc7, img->data(), w, h, blocks.data());
        asset::bcDecodeLevel(asset::BcFormat::Bc7, blocks.data(), w, h, back.data());
        CHECK(psnr(*img, back, 3) > floors[k++]);
    }
}

TEST_CASE("BC encoders are deterministic: the thread count does not change a byte") {
    const auto src = testImage(96, 80, true);
    for (auto format : {asset::BcFormat::Bc7, asset::BcFormat::Bc5, asset::BcFormat::Bc4}) {
        std::vector<uint8_t> a(asset::bcLevelBytes(format, 96, 80)), b(a.size()), c(a.size());
        asset::BcOptions one, many, again;
        one.threads = 1;
        many.threads = 7;
        asset::bcEncodeLevel(format, src.data(), 96, 80, a.data(), one);
        asset::bcEncodeLevel(format, src.data(), 96, 80, b.data(), many);
        asset::bcEncodeLevel(format, src.data(), 96, 80, c.data(), again);
        CHECK(a == b);
        CHECK(a == c);
    }
}

TEST_CASE("BC encoders handle 1x1, 4x4 and sizes that are not multiples of 4") {
    for (auto format : {asset::BcFormat::Bc7, asset::BcFormat::Bc5, asset::BcFormat::Bc4}) {
        for (auto [w, h] : {std::pair<uint32_t, uint32_t>{1, 1}, {4, 4}, {2, 7}, {5, 3}, {13, 6}}) {
            std::vector<uint8_t> src(size_t(w) * h * 4);
            for (size_t i = 0; i < src.size(); i += 4) {
                const uint8_t v = uint8_t(30 + (i / 4) * 2);
                src[i] = v; src[i + 1] = uint8_t(200 - v / 2); src[i + 2] = 90; src[i + 3] = 255;
            }
            std::vector<uint8_t> blocks(asset::bcLevelBytes(format, w, h), 0xcd), back(src.size());
            CHECK(blocks.size() == size_t((w + 3) / 4) * ((h + 3) / 4) * asset::bcBlockBytes(format));
            asset::bcEncodeLevel(format, src.data(), w, h, blocks.data());
            CHECK(asset::bcDecodeLevel(format, blocks.data(), w, h, back.data()));
            const int channels = format == asset::BcFormat::Bc7 ? 4 : format == asset::BcFormat::Bc5 ? 2 : 1;
            CHECK(psnr(src, back, channels) > 38.0);
        }
    }
}

TEST_CASE("BC4 and BC5 reproduce flat blocks exactly and gradients closely") {
    const uint32_t w = 64, h = 32;
    std::vector<uint8_t> flat(size_t(w) * h * 4, 77), grad(size_t(w) * h * 4, 255);
    for (uint32_t y = 0; y < h; ++y)
        for (uint32_t x = 0; x < w; ++x) {
            uint8_t* p = &grad[(size_t(y) * w + x) * 4];
            p[0] = uint8_t(x * 255 / (w - 1)); p[1] = uint8_t(255 - y * 255 / (h - 1)); p[2] = 0;
        }
    for (auto format : {asset::BcFormat::Bc4, asset::BcFormat::Bc5}) {
        std::vector<uint8_t> blocks(asset::bcLevelBytes(format, w, h)), back(flat.size());
        asset::bcEncodeLevel(format, flat.data(), w, h, blocks.data());
        asset::bcDecodeLevel(format, blocks.data(), w, h, back.data());
        for (size_t i = 0; i < back.size(); i += 4) {
            REQUIRE(back[i] == 77);
            if (format == asset::BcFormat::Bc5) REQUIRE(back[i + 1] == 77);
        }
        asset::bcEncodeLevel(format, grad.data(), w, h, blocks.data());
        asset::bcDecodeLevel(format, blocks.data(), w, h, back.data());
        CHECK(psnr(grad, back, format == asset::BcFormat::Bc5 ? 2 : 1) > 48.0);
    }
}

TEST_CASE("BC5 footprint strips match decoded covariance at every mip and thread count") {
    TaskSystem workers;
    workers.init(4);
    constexpr auto format = asset::BcFormat::Bc5;
    for (auto [w, h] : {std::pair<uint32_t, uint32_t>{1, 1},
                        {1, 17},
                        {19, 1},
                        {3, 5},
                        {7, 9},
                        {32, 31},
                        {12, 8},
                        {33, 34},
                        {1025, 777},
                        {1024, 1024}}) {
        CAPTURE(w);
        CAPTURE(h);
        std::vector<uint8_t> blocks(asset::bcLevelBytes(format, w, h));
        for (size_t i = 0; i < blocks.size(); ++i) blocks[i] = static_cast<uint8_t>((i * 74563) ^ (i >> 7));
        std::vector<uint8_t> decoded(size_t(w) * h * 4);
        REQUIRE(asset::bcDecodeLevel(format, blocks.data(), w, h, decoded.data()));
        const auto chain = asset::buildNormalFootprint(decoded.data(), w, h, false, true);
        CHECK(asset::buildNormalFootprint(decoded.data(), w, h, false, true, &workers) == chain);
        CHECK(asset::buildNormalFootprint(decoded.data(), w, h, true, true, &workers) ==
              asset::buildNormalFootprint(decoded.data(), w, h, true, true));
        for (bool srgb : {false, true})
            CHECK(asset::buildMipChainRgba8(decoded.data(), w, h, srgb, nullptr, &workers) ==
                  asset::buildMipChainRgba8(decoded.data(), w, h, srgb, nullptr));
        CHECK(asset::buildMipChainNormalRgba8(decoded.data(), w, h, nullptr, &workers) ==
              asset::buildMipChainNormalRgba8(decoded.data(), w, h, nullptr));
        const auto count = (chain.size() - decoded.size()) / 6;
        const auto* directions = chain.data() + decoded.size() + count * 4;
        std::vector<uint8_t> expected(count * 4);
        for (size_t i = 0; i < count; ++i) {
            expected[4 * i] = directions[2 * i];
            expected[4 * i + 1] = directions[2 * i + 1];
            expected[4 * i + 2] = chain[decoded.size() + 4 * i + 3];
        }
        CHECK(asset::buildBc5Footprint(blocks.data(), w, h) == expected);
        CHECK(asset::buildBc5Footprint(blocks.data(), w, h, &workers) == expected);
    }
}

TEST_CASE("RGBA8 mip levels conserve odd borders and linear light") {
    const uint8_t pair[]{0, 255, 0, 0, 255, 0, 0, 255};
    const auto encoded = asset::buildMipChainRgba8(pair, 2, 1, true, nullptr);
    REQUIRE(encoded.size() == 12);
    CHECK(encoded[8] == 188);
    CHECK(encoded[9] == 188);
    CHECK(encoded[10] == 0);
    CHECK(encoded[11] == 128);

    // Compare every footprint with a separate continuous box/texel intersection calculation.
    for (uint32_t w = 1; w <= 11; ++w) {
        for (uint32_t h = 1; h <= 11; ++h) {
            const auto pixels = testImage(w, h, false);
            uint32_t levels = 0;
            const auto chain = asset::buildMipChainRgba8(pixels.data(), w, h, false, &levels);
            REQUIRE(std::equal(pixels.begin(), pixels.end(), chain.begin()));
            size_t offset = 0;
            uint32_t sw = w, sh = h;
            for (uint32_t level = 1; level < levels; ++level) {
                const uint32_t dw = std::max(1u, sw / 2), dh = std::max(1u, sh / 2);
                const size_t next = offset + size_t(sw) * sh * 4;
                for (uint32_t y = 0; y < dh; ++y) {
                    for (uint32_t x = 0; x < dw; ++x) {
                        double sum[4]{};
                        const double dx = double(sw) / dw, dy = double(sh) / dh;
                        for (uint32_t j = 0; j < sh; ++j) {
                            const double sy = std::max(0.0, std::min((y + 1) * dy, j + 1.0) - std::max(y * dy, double(j)));
                            for (uint32_t i = 0; i < sw; ++i) {
                                const double sx = std::max(0.0, std::min((x + 1) * dx, i + 1.0) - std::max(x * dx, double(i)));
                                for (int c = 0; c < 4; ++c) sum[c] += sx * sy * chain[offset + (j * sw + i) * 4 + c];
                            }
                        }
                        for (int c = 0; c < 4; ++c) {
                            CHECK(chain[next + (y * dw + x) * 4 + c] == std::floor(sum[c] / (dx * dy) + 0.500000001));
                        }
                    }
                }
                sw = dw;
                sh = dh;
                offset = next;
            }
            CHECK(offset + 4 == chain.size());
        }
    }
}

TEST_CASE("the mip chain encoder lays levels out back to back, the normal-map chain renormalises") {
    const uint32_t w = 100, h = 60;
    const auto src = testImage(w, h, false);
    uint32_t levels = 0;
    const auto chain = asset::buildMipChainRgba8(src.data(), w, h, true, &levels);
    const auto encoded = asset::bcEncodeChain(asset::BcFormat::Bc7, chain.data(), w, h, levels);
    CHECK(encoded.size() == asset::bcChainBytes(asset::BcFormat::Bc7, w, h, levels));
    CHECK(levels == asset::mipLevelCount(w, h));

    // a map of normals tilted in opposite directions: the averaged level has a short vector that must come back to unit length
    std::vector<uint8_t> normals(8 * 8 * 4, 255);
    for (int i = 0; i < 64; ++i) {
        const bool left = (i % 2) == 0;
        normals[size_t(i) * 4 + 0] = left ? 40 : 215;   // x about -0.69 / +0.69
        normals[size_t(i) * 4 + 1] = 128;
        normals[size_t(i) * 4 + 2] = 180;
    }
    uint32_t nl = 0;
    const auto nchain = asset::buildMipChainNormalRgba8(normals.data(), 8, 8, &nl);
    const uint8_t* mip1 = nchain.data() + 8 * 8 * 4;   // level 1 is 4x4
    float v[3];
    for (int c = 0; c < 3; ++c) v[c] = mip1[c] / 255.0f * 2.0f - 1.0f;
    CHECK(std::sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) == doctest::Approx(1.0f).epsilon(0.02));
}

TEST_CASE("texture cook policy: size, alignment and use pick the format") {
    auto image = [](uint32_t w, uint32_t h) { asset::DecodedImage i; i.width = w; i.height = h; i.data.assign(size_t(w) * h * 4, 200); return i; };
    asset::TextureCookRequest color, normal, mask, off;
    normal.use = asset::TextureUse::Normal; normal.srgb = false;
    mask.use = asset::TextureUse::Mask; mask.srgb = false;
    off.format = "rgba8";
    CHECK(asset::chooseTextureFormat(image(512, 512), color) == "bc7");
    CHECK(asset::chooseTextureFormat(image(512, 256), normal) == "bc5");
    CHECK(asset::chooseTextureFormat(image(256, 256), mask) == "bc4");
    CHECK(asset::chooseTextureFormat(image(128, 512), color) == "rgba8");   // too small
    CHECK(asset::chooseTextureFormat(image(510, 512), color) == "rgba8");   // not a multiple of 4
    CHECK(asset::chooseTextureFormat(image(512, 512), off) == "rgba8");
    asset::TextureCookRequest forced;
    forced.format = "bc7";
    CHECK(asset::chooseTextureFormat(image(64, 64), forced) == "bc7");      // an explicit format ignores the size policy
    CHECK(asset::chooseTextureFormat(image(62, 64), forced) == "rgba8");    // but not the alignment
    auto cooked = asset::cookTexture(image(256, 256), color);
    REQUIRE(cooked.ok());
    CHECK(cooked.value().levels == 9);
    CHECK(cooked.value().data.size() == asset::bcChainBytes(asset::BcFormat::Bc7, 256, 256, 9));
}

TEST_CASE("cooking a glTF compresses its large textures and the cook key follows the switch") {
    const fs::path dir = fs::temp_directory_path() / "nova-asset-tests-bc";
    fs::remove_all(dir);
    // 256x256 24-bit BMP texture next to a one-triangle model
    {
        fs::create_directories(dir);
        const uint32_t w = 256, h = 256, rowBytes = w * 3, size = 54 + rowBytes * h;
        std::vector<uint8_t> bmp(size, 0);
        bmp[0] = 'B'; bmp[1] = 'M';
        auto put32 = [&](size_t at, uint32_t v) { std::memcpy(&bmp[at], &v, 4); };
        put32(2, size); put32(10, 54); put32(14, 40); put32(18, w); put32(22, h);
        bmp[26] = 1; bmp[28] = 24;
        for (uint32_t y = 0; y < h; ++y)
            for (uint32_t x = 0; x < w; ++x) { bmp[54 + y * rowBytes + x * 3] = uint8_t(x); bmp[54 + y * rowBytes + x * 3 + 1] = uint8_t(y); bmp[54 + y * rowBytes + x * 3 + 2] = 99; }
        std::ofstream(dir / "t.bmp", std::ios::binary).write(reinterpret_cast<const char*>(bmp.data()), std::streamsize(bmp.size()));
    }
    const fs::path source = writeTriangle(
        dir, 2.0f,
        R"("materials":[{"pbrMetallicRoughness":{"baseColorTexture":{"index":0},"metallicFactor":0,"roughnessFactor":0.6},"normalTexture":{"index":0}}],)"
        R"("textures":[{"source":0}],"images":[{"uri":"t.bmp"}])");
    auto cookedFormats = [&](bool compress) {
        asset::CookOptions options;
        options.compressTextures = compress;
        const fs::path out = dir / (compress ? "c.nbake" : "r.nbake");
        auto report = asset::cookGltf(source, out, options);
        REQUIRE(report.ok());
        std::string bytes;
        {
            std::ifstream in(out, std::ios::binary);
            bytes.assign((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
        }
        uint32_t jsonBytes = 0;
        std::memcpy(&jsonBytes, bytes.data() + 4, 4);
        const auto header = nlohmann::json::parse(bytes.substr(12, jsonBytes));
        std::vector<std::string> formats;
        for (const auto& t : header["textures"]) formats.push_back(t["format"].get<std::string>());
        return formats;
    };
    // the same image is read as colour and as a normal map, so there is one BC7 texture per use (no BC5: the colour slot needs the blue channel)
    const auto on = cookedFormats(true), off = cookedFormats(false);
    REQUIRE(on.size() == 2);
    for (const auto& f : on) CHECK(f == "bc7");
    REQUIRE(off.size() == 2);
    for (const auto& f : off) CHECK(f == "rgba8");
    asset::CookOptions a, b;
    b.compressTextures = false;
    CHECK(asset::hashSourceFiles(source, a) != asset::hashSourceFiles(source, b));
    nlohmann::json authored;
    { std::ifstream file(source); file >> authored; }
    for (int filter : {9728, 9729, 9984, 9985, 9986, 9987}) {
        authored["samplers"] = {{{"minFilter", filter}, {"magFilter", 9728}, {"wrapS", 33071}, {"wrapT", 33648}}};
        authored["textures"][0]["sampler"] = 0;
        { std::ofstream file(source); file << authored.dump(); }
        for (bool compress : {false, true}) {
            asset::CookOptions options;
            options.compressTextures = compress;
            const auto out = dir / "sampler.nbake";
            REQUIRE(asset::cookGltf(source, out, options).ok());
            std::ifstream file(out, std::ios::binary);
            const std::string bytes((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
            uint32_t jsonBytes = 0;
            std::memcpy(&jsonBytes, bytes.data() + 4, 4);
            const auto header = nlohmann::json::parse(bytes.substr(12, jsonBytes));
            REQUIRE(header["textures"].size() == 2);
            for (const auto& texture : header["textures"]) {
                const bool mips = filter != 9728 && filter != 9729;
                CHECK(texture["mips"] == (mips ? 9 : 1));
                CHECK(texture["minFilter"] == (filter == 9728 || filter == 9984 || filter == 9986 ? "nearest" : "linear"));
                CHECK(texture["mipFilter"] == (filter == 9984 || filter == 9985 ? "nearest" : "linear"));
                CHECK(texture["magFilter"] == "nearest");
                CHECK(texture["wrapS"] == "clamp");
                CHECK(texture["wrapT"] == "mirror");
                const uint64_t expected = compress ? asset::bcChainBytes(asset::BcFormat::Bc7, 256, 256, mips ? 9 : 1) : (mips ? 349524u : 262144u);
                CHECK(texture["size"] == expected);
            }
        }
    }
    fs::remove_all(dir);
}


TEST_CASE("glTF invalid samplers are diagnosed without replacing them with defaults or losing other textures") {
    const fs::path dir = fs::temp_directory_path() / "nova-asset-tests-sampler-validation";
    fs::create_directories(dir);
    // One generated 4x4 BMP shared by an invalid base map and a valid emissive map.
    std::vector<uint8_t> bmp(102, 100);
    bmp[0] = 'B'; bmp[1] = 'M';
    auto put32 = [&](size_t at, uint32_t value) { std::memcpy(bmp.data() + at, &value, 4); };
    put32(2, 102); put32(6, 0); put32(10, 54); put32(14, 40); put32(18, 4); put32(22, 4);
    put32(26, 24u * 65536u + 1u); put32(30, 0); put32(34, 48);
    std::ofstream(dir / "t.bmp", std::ios::binary).write(reinterpret_cast<const char*>(bmp.data()), std::streamsize(bmp.size()));
    const auto source = writeTriangle(dir, 2.0f,
        R"("materials":[{"pbrMetallicRoughness":{"baseColorTexture":{"index":0}},"emissiveTexture":{"index":1}}],)"
        R"("textures":[{"source":0},{"source":0}],"images":[{"uri":"t.bmp"}])");
    nlohmann::json base;
    { std::ifstream file(source); file >> base; }
    std::vector<nlohmann::json> cases;
    for (auto value : nlohmann::json::array({-1, -2, 1, 0.5, nullptr, true, "0", 4294967296ull, 9007199254740991ull})) {
        auto authored = base;
        authored["samplers"] = nlohmann::json::array({nlohmann::json::object()});
        authored["textures"][0]["sampler"] = value;
        cases.push_back(authored);
    }
    auto missing = base;
    missing["textures"][0]["sampler"] = 0;
    cases.push_back(missing);
    for (auto table : nlohmann::json::array({nullptr, nlohmann::json::object(), "invalid", nlohmann::json::array({nullptr}), nlohmann::json::array({7}), nlohmann::json::array({nlohmann::json::array()})})) {
        auto authored = missing;
        authored["samplers"] = table;
        cases.push_back(authored);
    }
    for (auto [field, legal] : {std::pair{"minFilter", 9728}, {"magFilter", 9729}, {"wrapS", 10497}, {"wrapT", 33071}}) {
        for (auto value : nlohmann::json::array({nullptr, true, std::to_string(legal), legal + 0.5, uint64_t(legal) + 4294967296ull, -1, 1234})) {
            auto authored = missing;
            authored["samplers"] = nlohmann::json::array({{{field, value}}});
            cases.push_back(authored);
        }
    }
    REQUIRE(cases.size() == 44);
    asset::CookOptions options;
    options.compressTextures = false;
    for (const auto& authored : cases) {
        CAPTURE(authored.dump());
        { std::ofstream file(source); file << authored.dump(); }
        const auto report = asset::cookGltf(source, dir / "out.nbake", options);
        REQUIRE(report.ok());
        CHECK(std::any_of(report.value().findings.begin(), report.value().findings.end(), [](const auto& f) { return f.code == "bad-texture" && f.message.find("sampler") != std::string::npos; }));
        std::ifstream file(dir / "out.nbake", std::ios::binary);
        const std::string bytes((std::istreambuf_iterator<char>(file)), std::istreambuf_iterator<char>());
        uint32_t jsonBytes = 0;
        std::memcpy(&jsonBytes, bytes.data() + 4, 4);
        const auto header = nlohmann::json::parse(bytes.substr(12, jsonBytes));
        REQUIRE(header["textures"].size() == 1);
        CHECK_FALSE(header["materials"][0]["textures"].contains("baseColor"));
        CHECK(header["materials"][0]["textures"].contains("emissive"));
    }
    fs::remove_all(dir);
}

TEST_CASE("glTF cache follows external bytes, not file time, for JSON and binary models") {
    const fs::path dir = fs::temp_directory_path() / ("nova-asset-test-dependency-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    REQUIRE(fs::create_directory(dir));
    const auto source = writeTriangle(dir, 2.0f, R"("materials":[{}],"images":[{"uri":"external%20image.png"}])");
    std::ifstream src(source, std::ios::binary);
    std::string body{std::istreambuf_iterator<char>(src), std::istreambuf_iterator<char>()};
    src.close();
    while (body.size() % 4) body.push_back(' ');
    const auto binary = dir / "tri.glb";
    {
        const uint32_t header[] = {0x46546c67, 2, static_cast<uint32_t>(body.size() + 20), static_cast<uint32_t>(body.size()), 0x4e4f534a};
        std::ofstream glb(binary, std::ios::binary);
        glb.write(reinterpret_cast<const char*>(header), sizeof(header));
        glb.write(body.data(), static_cast<std::streamsize>(body.size()));
    }
    const auto image = dir / "external image.png";
    const auto buffer = dir / "tri.bin";
    for (const auto& model : {source, binary}) {
        const auto key = [&] { return asset::hashSourceFiles(model, {}); };
        std::string data(65537, '0');  // changed byte follows a full IO block; not decoded as a texture
        std::ofstream(image, std::ios::binary) << data;
        const auto first = key();
        const auto time = fs::last_write_time(image);
        data.back() = '1';
        std::ofstream(image, std::ios::binary) << data;
        fs::last_write_time(image, time);
        const auto second = key();
        CHECK(first != second);
        fs::last_write_time(image, time + std::chrono::seconds(60));
        CHECK(key() == second);
        const auto bufferTime = fs::last_write_time(buffer);
        const float extent = model == binary ? 4.0f : 3.0f;
        {
            std::fstream file(buffer, std::ios::in | std::ios::out | std::ios::binary);
            file.seekp(3 * sizeof(float));
            file.write(reinterpret_cast<const char*>(&extent), sizeof(extent));
        }
        fs::last_write_time(buffer, bufferTime);
        CHECK(key() != second);
        const auto output = dir / "result.nbake";
        REQUIRE(asset::cookGltf(model, output).ok());
        std::ifstream in(output, std::ios::binary);
        in.seekg(4);
        uint32_t size = 0;
        in.read(reinterpret_cast<char*>(&size), 4);
        REQUIRE(size > 0);
        in.seekg(12);
        std::string metadata(size, ' ');
        in.read(metadata.data(), size);
        const auto json = nlohmann::json::parse(metadata);
        CHECK(json["report"]["max"][0].get<float>() == extent);
        CHECK(json["externalUris"] == nlohmann::json::array({"external%20image.png", "tri.bin"}));
    }
    for (const auto& file : {source, binary, image, buffer, dir / "result.nbake"}) fs::remove(file);
    fs::remove(dir);
}
