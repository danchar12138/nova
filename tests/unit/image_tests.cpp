#include <doctest/doctest.h>

#include <algorithm>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <vector>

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
