#include <doctest/doctest.h>

#include <algorithm>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <vector>

#include "nova/asset/image.h"
#include "nova/core/file_io.h"
#include "nova/core/image_io.h"

using namespace nova;
namespace fs = std::filesystem;

namespace {
std::vector<uint8_t> readAll(const fs::path& p) {
    std::ifstream in(p, std::ios::binary);
    return {std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>()};
}
}  // namespace

TEST_CASE("halfToFloat decodes IEEE half values") {
    CHECK(halfToFloat(0x0000) == 0.0f);
    CHECK(halfToFloat(0x3c00) == 1.0f);
    CHECK(halfToFloat(0xc000) == -2.0f);
    CHECK(halfToFloat(0x3800) == 0.5f);
    CHECK(halfToFloat(0x7bff) == 65504.0f);
}

TEST_CASE("writePng writes a PNG file and creates directories") {
    fs::path dir = fs::temp_directory_path() / "nova-test-img-png";
    fs::path file = dir / "sub" / "a.png";
    const uint8_t pixels[2 * 2 * 4] = {255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 1, 2, 3, 255};
    auto r = writePng(file, 2, 2, pixels, 8);
    REQUIRE(r.ok());
    auto bytes = readAll(file);
    REQUIRE(bytes.size() > 8);
    const uint8_t sig[8] = {0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a};
    CHECK(std::equal(sig, sig + 8, bytes.begin()));
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST_CASE("PNG replacement preserves a complete prior frame on failure and leaves no staging files") {
    const auto dir = fs::temp_directory_path() / "nova-atomic-png";
    const auto file = dir / "frame.png";
    const uint8_t red[4] = {255, 0, 0, 255}, blue[4] = {0, 0, 255, 255};
    REQUIRE(writePng(file, 1, 1, red, 4).ok());
    const auto before = readAll(file);
    CHECK_FALSE(writePng(file, 1, 1, blue, 2).ok());
    CHECK(readAll(file) == before);
    REQUIRE(writePng(file, 1, 1, blue, 4).ok());
    CHECK(readAll(file) != before);
    fs::create_directory(dir / "blocked.png");
    CHECK_FALSE(writePng(dir / "blocked.png", 1, 1, red, 4).ok());
    CHECK(fs::is_directory(dir / "blocked.png"));
    for (const auto& entry : fs::directory_iterator(dir)) CHECK(entry.path().extension() == ".png");
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST_CASE("PNG omits only fully opaque alpha and ignores padding outside the crop") {
    constexpr uint32_t width = 3, height = 2, pitch = 17;
    const auto file = fs::temp_directory_path() / "nova-png-crop.png";
    // No padding after the last pixel. The first row's padding includes a zero in the alpha lane.
    std::vector<uint8_t> src(pitch + width * 4, 0);
    std::vector<uint8_t> expected{1, 2, 3, 255, 50, 60, 70, 255, 240, 250, 0, 255,
                                  2, 3, 4, 255, 51, 61, 71, 255, 241, 251, 1, 255};
    const uint8_t alphas[] = {255, 254, 0};
    for (uint8_t alpha : alphas) {
        CAPTURE(alpha);
        expected.back() = alpha;
        for (size_t y = 0; y < height; ++y)
            std::copy_n(expected.data() + y * width * 4, width * 4, src.data() + y * pitch);
        auto encoded = encodePng(width, height, src.data(), pitch);
        REQUIRE(encoded.ok());
        REQUIRE(encoded.value().size() > 25);
        CHECK(encoded.value()[24] == 8);
        CHECK(encoded.value()[25] == (alpha == 255 ? 2 : 6));
        REQUIRE(writePng(file, width, height, src.data(), pitch).ok());
        CHECK(readAll(file) == encoded.value());
        auto image = readPng(file);
        REQUIRE(image.ok());
        CHECK(image.value().rgba == expected);
        auto assetImage = asset::decodeImageMemory(encoded.value(), "crop.png");
        REQUIRE(assetImage.ok());
        CHECK(assetImage.value().data == expected);
    }
    std::error_code ec;
    fs::remove(file, ec);
}

TEST_CASE("PNG compresses alternating vertical and two-neighbor predictions without changing samples") {
    constexpr uint32_t width = 513, height = 64, pitch = width * 4;
    std::vector<uint8_t> src(height * pitch);
    uint32_t seed = 23;
    for (size_t i = 0; i < pitch; ++i) {
        seed = seed * 1664525u + 1013904223u;
        src[i] = static_cast<uint8_t>(seed >> 24);
    }
    // Every row differs. Alternate small vertical steps with predictions from the left and above.
    for (size_t y = 1; y < height; ++y) {
        auto* row = src.data() + y * pitch;
        const auto* above = row - pitch;
        for (size_t i = 0; i < pitch; ++i) {
            const int left = i < 4 ? 0 : row[i - 4];
            row[i] = static_cast<uint8_t>(y % 2 ? above[i] + 1 + i % 3 : (left + above[i]) / 2);
        }
    }
    for (bool opaque : {false, true}) {
        CAPTURE(opaque);
        if (opaque) {
            for (size_t i = 3; i < src.size(); i += 4) src[i] = 255;
        }
        auto encoded = encodePng(width, height, src.data(), pitch);
        REQUIRE(encoded.ok());
        CHECK(encoded.value().size() < src.size() / 8);
        auto decoded = asset::decodeImageMemory(encoded.value(), "columns.png");
        REQUIRE(decoded.ok());
        CHECK(decoded.value().data == src);
    }
}

TEST_CASE("PNG rejects invalid layouts before scanning alpha") {
    const uint8_t pixel[] = {1, 2, 3, 255};
    CHECK_FALSE(encodePng(1, 1, nullptr, 4).ok());
    CHECK_FALSE(encodePng(2, 1, pixel, 4).ok());
    CHECK_FALSE(encodePng(1, 3, pixel, INT32_MAX).ok());
    CHECK_FALSE(encodePng(1, 1u << 28, pixel, 4).ok());
}

TEST_CASE("streamed PNG keeps incompressible padded rows, alpha and trailing bytes") {
    constexpr uint32_t width = 513, height = 113, pitch = width * 4 + 7;
    std::vector<uint8_t> src(pitch * height - 7);
    uint32_t value = 37;
    for (auto& c : src) {
        value = value * 1664525u + 1013904223u;
        c = static_cast<uint8_t>(value >> 24);
    }
    const auto file = fs::temp_directory_path() / "nova-noise.png";
    PngTiming timing;
    REQUIRE(writePng(file, width, height, src.data(), pitch, &timing).ok());
    auto decoded = readPng(file);
    REQUIRE(decoded.ok());
    REQUIRE(decoded.value().rgba.size() == width * height * 4);
    for (size_t y = 0; y < height; ++y)
        CHECK(std::equal(src.data() + y * pitch, src.data() + y * pitch + width * 4,
                         decoded.value().rgba.data() + y * width * 4));
    CHECK(timing.encodeNs > 0);
    CHECK(timing.writeNs > 0);
    std::error_code ec;
    fs::remove(file, ec);
}

TEST_CASE("HDR PNG keeps PQ metadata and expands 10-bit channels in RGB order") {
    const uint32_t src[] = {0x3ffu, 0x200u << 10, 0, 0x3ffu << 20, 0x3fffffffu};
    const auto file = fs::temp_directory_path() / "nova-pq-check.png";
    REQUIRE(writePngHdr10(file, 2, 2, src, 12).ok());
    const auto bytes = readAll(file);
    REQUIRE(bytes.size() > 45);
    CHECK(bytes[24] == 16);
    CHECK(bytes[25] == 2);
    const std::vector<uint8_t> cicp = {'c', 'I', 'C', 'P', 9, 16, 0, 1};
    CHECK(std::equal(cicp.begin(), cicp.end(), bytes.begin() + 37));
    auto decoded = readPng(file);
    REQUIRE(decoded.ok());
    const std::vector<uint8_t> expected = {255, 0, 0, 255, 0, 128, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255};
    CHECK(decoded.value().rgba == expected);
    std::error_code ec;
    fs::remove(file, ec);
}

TEST_CASE("writeExrHalf writes the EXR magic number and at least the pixel payload") {
    fs::path dir = fs::temp_directory_path() / "nova-test-img-exr";
    fs::path file = dir / "a.exr";
    std::vector<uint16_t> pixels(3 * 2 * 4, 0x3c00);  // 3x2 all ones
    auto r = writeExrHalf(file, 3, 2, pixels.data(), 3 * 4 * 2);
    REQUIRE(r.ok());
    auto bytes = readAll(file);
    REQUIRE(bytes.size() > 8);
    CHECK(bytes[0] == 0x76);
    CHECK(bytes[1] == 0x2f);
    CHECK(bytes[2] == 0x31);
    CHECK(bytes[3] == 0x01);
    CHECK(bytes.size() >= 2 * (3 * 4 * 2 + 8));
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST_CASE("image writers report failure instead of throwing") {
    const uint8_t px[4] = {0, 0, 0, 255};
    // A regular file where a directory is needed makes the parent impossible to create.
    fs::path blocker = fs::temp_directory_path() / "nova-test-blocker";
    std::ofstream(blocker) << "x";
    CHECK_FALSE(writePng(blocker / "x.png", 1, 1, px, 4).ok());
    std::error_code ec;
    fs::remove(blocker, ec);
    CHECK_FALSE(writePng(fs::temp_directory_path() / "nova-zero.png", 0, 0, px, 0).ok());
}

TEST_CASE("incremental and file-backed contact sheets match in request order") {
    const auto dir = fs::temp_directory_path() / "nova-contact-sheet-test";
    ContactSheet sheet(2);
    Image red{1, 1, {255, 0, 0, 255}}, blue{1, 1, {0, 0, 255, 255}};
    REQUIRE(sheet.append(red, "F2").ok());
    CHECK_FALSE(sheet.write(dir / "partial.png").ok());
    REQUIRE(sheet.append(blue, "F9").ok());
    CHECK_FALSE(sheet.append(blue, "F10").ok());
    REQUIRE(sheet.write(dir / "grid.png").ok());
    REQUIRE(writePng(dir / "r.png", 1, 1, red.rgba.data(), 4).ok());
    const std::vector<ContactCell> cells{{dir / "r.png", "F2"}, {dir / "b.png", "F9"}};
    CHECK_FALSE(writeContactSheet(dir / "files.png", cells).ok());
    REQUIRE(writePng(dir / "b.png", 1, 1, blue.rgba.data(), 4).ok());
    REQUIRE(writeContactSheet(dir / "files.png", cells).ok());
    CHECK(readAll(dir / "files.png") == readAll(dir / "grid.png"));
    auto grid = readPng(dir / "grid.png");
    REQUIRE(grid.ok());
    CHECK(grid.value().rgba[(200 * grid.value().width + 100) * 4] == 255);
    CHECK(grid.value().rgba[(200 * grid.value().width + 600) * 4 + 2] == 255);
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST_CASE("publication refuses occupied destinations and unlinks a replaced shared frame") {
    const auto dir = fs::temp_directory_path() / "nova-test-shared-frame";
    fs::create_directories(dir);
    const auto file = dir / "a", other = dir / "b";
    const std::vector<uint8_t> first{1, 2}, second{4, 5};
    REQUIRE(publishBytes(file, first, true).ok());
    CHECK_FALSE(publishBytes(file, second, false).ok());
    CHECK(readAll(file) == first);
    std::error_code ec;
    fs::create_hard_link(file, other, ec);
    REQUIRE(publishBytes(file, second, true).ok());
    CHECK(readAll(file) == second);
    if (!ec)
        CHECK(readAll(other) == first);
    fs::remove_all(dir, ec);
}

TEST_CASE("PNG sharing is scoped to one batch and checks all bytes before linking") {
    const auto dir = fs::temp_directory_path() / "nova-test-shared-png";
    fs::create_directories(dir);
    PngStore store, next;
    PngTiming timing;
    std::vector<uint8_t> pixels(128 * 4, 128);
    auto write = [&](const char* name, PngStore& batch) {
        REQUIRE(writePng(dir / name, 128, 1, pixels.data(), 512, &timing, &batch).ok());
    };
    write("a.png", store);
    const auto bytes = readAll(dir / "a.png");
    write("b.png", store);
    CHECK(timing.shared + timing.skipped == 1);
    if (timing.shared) {
        CHECK(fs::equivalent(dir / "a.png", dir / "b.png"));
        CHECK(timing.sharedBytes == bytes.size());
    }
    write("c.png", next);
    CHECK_FALSE(fs::equivalent(dir / "c.png", dir / "a.png"));
    auto changed = bytes;
    changed[0] ^= 1;
    REQUIRE(publishBytes(dir / "c.png", changed, true).ok());
    write("d.png", next);
    CHECK(timing.shared == 0);
    CHECK(readAll(dir / "d.png") == bytes);
    CHECK(readAll(dir / "c.png") == changed);
    std::error_code ec;
    fs::remove_all(dir, ec);
}
