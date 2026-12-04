#include "nova/core/image_io.h"

#include <bit>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "nova/core/log.h"
#include "stb_image_write.h"

namespace nova {
namespace {

Result<void> ensureParent(const std::filesystem::path& path) {
    std::error_code ec;
    if (path.has_parent_path()) {
        std::filesystem::create_directories(path.parent_path(), ec);
        if (ec) {
            return makeError(err::IO_1, "cannot create directory " + path.parent_path().string() + ": " + ec.message());
        }
    }
    return {};
}

void putU32(std::vector<uint8_t>& out, uint32_t v) {
    for (int i = 0; i < 4; ++i) out.push_back(static_cast<uint8_t>(v >> (8 * i)));
}
void putU64(std::vector<uint8_t>& out, uint64_t v) {
    for (int i = 0; i < 8; ++i) out.push_back(static_cast<uint8_t>(v >> (8 * i)));
}
void putStr(std::vector<uint8_t>& out, const char* s) {
    out.insert(out.end(), s, s + std::strlen(s) + 1);  // includes the terminating NUL
}
void putAttrHeader(std::vector<uint8_t>& out, const char* name, const char* type, uint32_t size) {
    putStr(out, name);
    putStr(out, type);
    putU32(out, size);
}

}  // namespace

float halfToFloat(uint16_t h) {
    uint32_t sign = (h & 0x8000u) << 16;
    uint32_t exp = (h >> 10) & 0x1fu;
    uint32_t mant = h & 0x3ffu;
    uint32_t bits;
    if (exp == 0) {
        if (mant == 0) {
            bits = sign;
        } else {  // subnormal half -> normal float
            int shift = 0;
            while (!(mant & 0x400u)) {
                mant <<= 1;
                ++shift;
            }
            mant &= 0x3ffu;
            bits = sign | (static_cast<uint32_t>(113 - shift) << 23) | (mant << 13);
        }
    } else if (exp == 31) {
        bits = sign | 0x7f800000u | (mant << 13);
    } else {
        bits = sign | ((exp + 112) << 23) | (mant << 13);
    }
    return std::bit_cast<float>(bits);
}

Result<void> writePng(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint8_t* rgba,
                      uint32_t rowPitchBytes) {
    if (auto r = ensureParent(path); !r) return r;
    int ok = stbi_write_png(path.string().c_str(), static_cast<int>(width), static_cast<int>(height), 4, rgba,
                            static_cast<int>(rowPitchBytes));
    if (!ok) {
        return makeError(err::IO_1, "cannot write PNG " + path.string());
    }
    return {};
}

Result<void> writeExrHalf(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint16_t* rgba,
                          uint32_t rowPitchBytes) {
    if (auto r = ensureParent(path); !r) return r;

    std::vector<uint8_t> header;
    header.reserve(512);
    const uint8_t magic[] = {0x76, 0x2f, 0x31, 0x01, 0x02, 0x00, 0x00, 0x00};  // magic + version 2, single part
    header.insert(header.end(), magic, magic + sizeof(magic));

    // channels: A, B, G, R in alphabetical order, each HALF with 1x1 sampling.
    {
        std::vector<uint8_t> chlist;
        for (const char* name : {"A", "B", "G", "R"}) {
            putStr(chlist, name);
            putU32(chlist, 1);                                // pixel type HALF
            chlist.insert(chlist.end(), {0, 0, 0, 0});        // pLinear + 3 reserved bytes
            putU32(chlist, 1);                                // xSampling
            putU32(chlist, 1);                                // ySampling
        }
        chlist.push_back(0);
        putAttrHeader(header, "channels", "chlist", static_cast<uint32_t>(chlist.size()));
        header.insert(header.end(), chlist.begin(), chlist.end());
    }
    putAttrHeader(header, "compression", "compression", 1);
    header.push_back(0);  // NO_COMPRESSION
    for (const char* name : {"dataWindow", "displayWindow"}) {
        putAttrHeader(header, name, "box2i", 16);
        putU32(header, 0);
        putU32(header, 0);
        putU32(header, width - 1);
        putU32(header, height - 1);
    }
    putAttrHeader(header, "lineOrder", "lineOrder", 1);
    header.push_back(0);  // INCREASING_Y
    putAttrHeader(header, "pixelAspectRatio", "float", 4);
    putU32(header, std::bit_cast<uint32_t>(1.0f));
    putAttrHeader(header, "screenWindowCenter", "v2f", 8);
    putU32(header, 0);
    putU32(header, 0);
    putAttrHeader(header, "screenWindowWidth", "float", 4);
    putU32(header, std::bit_cast<uint32_t>(1.0f));
    header.push_back(0);  // end of header

    // Scanline offset table followed by one block per scanline: y, dataSize, then A, B, G, R rows.
    const uint32_t rowBytes = width * 2;
    const uint32_t blockBytes = 8 + 4 * rowBytes;
    const uint64_t firstBlock = header.size() + static_cast<uint64_t>(height) * 8;
    for (uint32_t y = 0; y < height; ++y) {
        putU64(header, firstBlock + static_cast<uint64_t>(y) * blockBytes);
    }

    std::FILE* file = std::fopen(path.string().c_str(), "wb");
    if (!file) {
        return makeError(err::IO_1, "cannot open " + path.string());
    }
    bool ok = std::fwrite(header.data(), 1, header.size(), file) == header.size();
    std::vector<uint8_t> block(blockBytes);
    for (uint32_t y = 0; ok && y < height; ++y) {
        const uint16_t* src = reinterpret_cast<const uint16_t*>(reinterpret_cast<const uint8_t*>(rgba) + y * rowPitchBytes);
        uint32_t yy = y, size = 4 * rowBytes;
        std::memcpy(block.data(), &yy, 4);
        std::memcpy(block.data() + 4, &size, 4);
        uint16_t* dst = reinterpret_cast<uint16_t*>(block.data() + 8);
        // Channel order in the file is A, B, G, R; pixels are interleaved R, G, B, A in memory.
        static constexpr int kSource[4] = {3, 2, 1, 0};
        for (int c = 0; c < 4; ++c) {
            for (uint32_t x = 0; x < width; ++x) {
                dst[c * width + x] = src[x * 4 + kSource[c]];
            }
        }
        ok = std::fwrite(block.data(), 1, block.size(), file) == block.size();
    }
    ok = (std::fclose(file) == 0) && ok;
    if (!ok) {
        return makeError(err::IO_1, "short write to " + path.string());
    }
    return {};
}

}  // namespace nova
