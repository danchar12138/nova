#include "nova/core/image_io.h"

#include <share.h>

#include <algorithm>
#include <array>
#include <bit>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/clock.h"
#include "nova/core/file_io.h"
#include "nova/core/log.h"
#include "stb_image.h"

// Use only the streaming compressor from the pinned SDL source. All storage belongs to the caller.
#define MINIZ_NO_MALLOC
#define MINIZ_SDL_NOUNUSED
#define MINIZ_LITTLE_ENDIAN 1
#include <miniz.h>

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

namespace {
uint32_t crc32Of(const uint8_t* data, size_t size) {
    static const auto table = [] {
        std::array<uint32_t, 256> t{};
        for (uint32_t n = 0; n < 256; ++n) {
            uint32_t c = n;
            for (int k = 0; k < 8; ++k) c = (c & 1u) ? 0xedb88320u ^ (c >> 1) : c >> 1;
            t[n] = c;
        }
        return t;
    }();
    uint32_t c = 0xffffffffu;
    for (size_t i = 0; i < size; ++i) c = table[(c ^ data[i]) & 0xffu] ^ (c >> 8);
    return c ^ 0xffffffffu;
}

void putBe32(std::vector<uint8_t>& out, uint32_t v) {
    for (int i = 3; i >= 0; --i) out.push_back(static_cast<uint8_t>(v >> (8 * i)));
}

void pngChunk(std::vector<uint8_t>& out, const char* type, const std::vector<uint8_t>& body) {
    putBe32(out, static_cast<uint32_t>(body.size()));
    const size_t begin = out.size();
    out.insert(out.end(), type, type + 4);
    out.insert(out.end(), body.begin(), body.end());
    putBe32(out, crc32Of(out.data() + begin, 4 + body.size()));
}

// Ignore row padding, including on cropped readbacks. Alpha must be exact even for the last pixel.
bool isOpaque(const uint8_t* src, size_t width, size_t height, size_t pitch) {
    for (size_t y = 0; y < height; ++y) {
        const auto* pixels = src + y * pitch;
        for (size_t x = 0; x < width; ++x)
            if (pixels[4 * x + 3] != 255)
                return false;
    }
    return true;
}

struct FilterCosts {
    int sub = 0, up = 0, average = 0, samples = 0;
};

// Estimate the signed byte residuals on at most 64 pixels. Limit the influence of isolated edges.
FilterCosts filterCosts(const uint8_t* pixels, const uint8_t* above, size_t width, size_t channels) {
    const auto cost = [](int diff) { return std::min(16, std::abs(static_cast<int8_t>(diff))); };
    FilterCosts costs;
    const size_t step = (width + 63) / 64;
    for (size_t x = 0; x < width; x += step) {
        for (size_t c = 0; c < channels; ++c) {
            const size_t i = 4 * x + c;
            const int value = pixels[i], left = x ? pixels[i - 4] : 0, up = above[i];
            costs.sub += cost(value - left);
            costs.up += cost(value - up);
            costs.average += cost(value - (left + up) / 2);
            ++costs.samples;
        }
    }
    return costs;
}

// Short matches often cost more than literals on filtered images. Keep miniz's fast path for noise.
bool useFilteredMatches(const uint8_t* src, size_t width, size_t height, size_t pitch, size_t channels) {
    int sum = 0, samples = 0;
    for (size_t y = 1; y < height; y += (height + 15) / 16) {
        const auto* pixels = src + y * pitch;
        const auto costs = filterCosts(pixels, pixels - pitch, width, channels);
        sum += std::min({costs.sub, costs.up, costs.average});
        samples += costs.samples;
    }
    // Sample up to 16 rows. Use filtered matches below half the maximum residual score.
    return sum < 8 * samples;
}

void filterRow(uint8_t* line, const uint8_t* pixels, const uint8_t* above, size_t width, size_t channels) {
    const auto costs = above ? filterCosts(pixels, above, width, channels) : FilterCosts{};
    const size_t row = width * 4;
    auto* dst = line + 1;
    // Prefer Sub on close scores to keep patterns stable across rows, and always on the first row.
    if (!above || 9 * costs.sub <= 10 * std::min(costs.up, costs.average)) {
        line[0] = 1;
        std::memcpy(dst, pixels, 4);
        for (size_t i = 4; i < row; ++i) dst[i] = static_cast<uint8_t>(pixels[i] - pixels[i - 4]);
    } else if (costs.up <= costs.average) {
        line[0] = 2;
        for (size_t i = 0; i < row; ++i) dst[i] = static_cast<uint8_t>(pixels[i] - above[i]);
    } else {
        line[0] = 3;
        for (size_t i = 0; i < 4; ++i) dst[i] = static_cast<uint8_t>(pixels[i] - above[i] / 2);
        for (size_t i = 4; i < row; ++i) dst[i] = static_cast<uint8_t>(pixels[i] - (pixels[i - 4] + above[i]) / 2);
    }
    // The predictors are channel-independent. Compact only after filtering at the source stride.
    if (channels == 3) {
        for (size_t x = 1; x < width; ++x) {
            dst[3 * x] = dst[4 * x];
            dst[3 * x + 1] = dst[4 * x + 1];
            dst[3 * x + 2] = dst[4 * x + 2];
        }
    }
}

// One scanline of scratch per encoder. Keep IDAT in the final buffer even for incompressible frames.
Result<std::vector<uint8_t>> encodeRows(uint32_t width, uint32_t height, const uint8_t* src, uint32_t pitch, bool pq) {
    const size_t row = width * (pq ? 6ull : 4ull);
    if (!src || !width || !height || width * 4ull > pitch || pitch > INT32_MAX || (height - 1ull) * pitch > INT32_MAX ||
        row + 1 > (INT32_MAX / 2) / height)
        return makeError(err::IO_1, "invalid PNG dimensions or row pitch, or filtered image exceeds 1 GiB - 1");
    const size_t channels = (pq || isOpaque(src, width, height, pitch)) ? 3 : 4;
    const size_t lineSize = width * channels * (pq ? 2 : 1) + 1;
    std::vector<uint8_t> out = {0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a};
    std::vector<uint8_t> ihdr;
    putBe32(ihdr, width);
    putBe32(ihdr, height);
    if (pq)
        ihdr.insert(ihdr.end(), {16, 2, 0, 0, 0});
    else if (channels == 3)
        ihdr.insert(ihdr.end(), {8, 2, 0, 0, 0});
    else
        ihdr.insert(ihdr.end(), {8, 6, 0, 0, 0});
    pngChunk(out, "IHDR", ihdr);
    if (pq)
        pngChunk(out, "cICP", {9, 16, 0, 1});
    const size_t length = out.size();
    out.insert(out.end(), {0, 0, 0, 0, 'I', 'D', 'A', 'T'});
    const auto append = [](const void* data, int size, void* context) {
        auto& dst = *static_cast<std::vector<uint8_t>*>(context);
        const auto* bytes = static_cast<const uint8_t*>(data);
        dst.insert(dst.end(), bytes, bytes + size);
        return 1;
    };
    auto compressor = std::make_unique_for_overwrite<tdefl_compressor>();
    int flags = TDEFL_WRITE_ZLIB_HEADER | TDEFL_GREEDY_PARSING_FLAG | 1;
    if (!pq && useFilteredMatches(src, width, height, pitch, channels))
        flags |= TDEFL_FILTER_MATCHES;
    if (tdefl_init(compressor.get(), append, &out, flags) != TDEFL_STATUS_OKAY)
        return makeError(err::IO_1, "cannot initialize PNG compression");
    std::vector<uint8_t> line(row + 1);
    for (size_t y = 0; y < height; ++y) {
        const auto* pixels = src + y * pitch;
        if (pq) {
            for (size_t x = 0; x < width; ++x) {
                uint32_t packed;
                std::memcpy(&packed, pixels + 4 * x, 4);
                for (size_t c = 0; c < 3; ++c) {
                    const auto v = (packed >> (10 * c)) & 1023u;
                    line[1 + x * 6 + c * 2] = static_cast<uint8_t>(v >> 2);
                    line[2 + x * 6 + c * 2] = static_cast<uint8_t>((v << 6) | (v >> 4));
                }
            }
        } else {
            filterRow(line.data(), pixels, y ? pixels - pitch : nullptr, width, channels);
        }
        const bool last = y + 1 == height;
        if (tdefl_compress_buffer(compressor.get(), line.data(), lineSize, last ? TDEFL_FINISH : TDEFL_NO_FLUSH) !=
            (last ? TDEFL_STATUS_DONE : TDEFL_STATUS_OKAY))
            return makeError(err::IO_1, "cannot compress PNG scanline");
    }
    const size_t size = out.size() - length - 8;
    for (size_t i = 0; i < 4; ++i) out[length + i] = static_cast<uint8_t>(size >> (24 - 8 * i));
    putBe32(out, crc32Of(out.data() + length + 4, size + 4));
    pngChunk(out, "IEND", {});
    return out;
}

Result<void> writeRows(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint8_t* src,
                       uint32_t pitch, bool pq, PngTiming* timing, PngStore* store) {
    if (auto r = ensureParent(path); !r)
        return r;
    const auto start = nowNs();
    auto png = encodeRows(width, height, src, pitch, pq);
    if (!png)
        return png.error();
    const auto encoded = nowNs();
    PngTiming stats;
    auto published = store ? store->publish(path, png.value(), stats) : publishBytes(path, png.value(), true);
    if (timing) {
        stats.encodeNs = encoded - start;
        stats.writeNs = nowNs() - encoded;
        *timing = stats;
    }
    return published;
}
}  // namespace

Result<void> PngStore::publish(const std::filesystem::path& path, std::span<const uint8_t> png, PngTiming& timing) {
    // The IDAT checksum immediately precedes IEND. It selects a slot, never proves equality.
    if (png.size() < 16)
        return publishBytes(path, png, true);
    const auto checksum = png.last(16);
    const auto slot = (static_cast<size_t>(checksum[2]) * 256 + checksum[3]) % files_.size();
    // Do not expose an unwritten candidate to another worker. Unrelated slots can publish in parallel.
    std::lock_guard lock(locks_[slot % locks_.size()]);
    auto& other = files_[slot];
    auto share = [&](std::span<const uint8_t> bytes) {
        if (other.empty() || other == path || other.parent_path() != path.parent_path())
            return false;
        std::error_code ec;
        if (!std::filesystem::is_regular_file(std::filesystem::symlink_status(other, ec)))
            return false;
        // A non-sharing writer or a temporarily unavailable file only costs a missed link.
        std::unique_ptr<std::FILE, decltype(&std::fclose)> file(_wfsopen(other.c_str(), L"rb", _SH_DENYWR),
                                                                std::fclose);
        if (!file)
            return false;
        std::array<uint8_t, 32768> block;
        while (!bytes.empty()) {
            const auto n = std::min(block.size(), bytes.size());
            if (std::fread(block.data(), 1, n, file.get()) != n || std::memcmp(block.data(), bytes.data(), n) != 0)
                return false;
            bytes = bytes.subspan(n);
        }
        if (std::fgetc(file.get()) != EOF || std::ferror(file.get()))
            return false;
        std::filesystem::create_hard_link(other, path, ec);
        if (ec)
            ++timing.skipped;
        return !ec;
    };
    if (share(png)) {
        timing.sharedBytes = png.size();
        timing.shared = 1;
        return {};
    }
    if (auto r = publishBytes(path, png, true); !r)
        return r;
    other = path;
    return {};
}

Result<std::vector<uint8_t>> encodePng(uint32_t width, uint32_t height, const uint8_t* rgba, uint32_t rowPitchBytes) {
    return encodeRows(width, height, rgba, rowPitchBytes, false);
}

Result<void> writePng(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint8_t* rgba,
                      uint32_t rowPitchBytes, PngTiming* timing, PngStore* store) {
    return writeRows(path, width, height, rgba, rowPitchBytes, false, timing, store);
}

Result<void> writePngHdr10(const std::filesystem::path& path, uint32_t width, uint32_t height, const uint32_t* rgb10a2,
                           uint32_t rowPitchBytes) {
    return writeRows(path, width, height, reinterpret_cast<const uint8_t*>(rgb10a2), rowPitchBytes, true, nullptr,
                     nullptr);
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


// ---- reading and contact sheets -------------------------------------------------------------------------------------

Result<Image> readPng(const std::filesystem::path& path) {
    int w = 0, h = 0, n = 0;
    std::string utf8 = path.string();
    uint8_t* data = stbi_load(utf8.c_str(), &w, &h, &n, 4);
    if (!data) return makeError(err::IO_1, "cannot read PNG " + utf8 + ": " + stbi_failure_reason());
    Image img;
    img.width = static_cast<uint32_t>(w);
    img.height = static_cast<uint32_t>(h);
    img.rgba.assign(data, data + static_cast<size_t>(w) * h * 4);
    stbi_image_free(data);
    return img;
}

namespace {

// 5x7 glyphs for the characters of frame labels (rows top to bottom, bit 4 = leftmost column).
struct Glyph { char c; uint8_t rows[7]; };
const Glyph kGlyphs[] = {
    {'0', {0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E}}, {'1', {0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E}},
    {'2', {0x0E, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1F}}, {'3', {0x1F, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0E}},
    {'4', {0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02}}, {'5', {0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E}},
    {'6', {0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E}}, {'7', {0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08}},
    {'8', {0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E}}, {'9', {0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C}},
    {'F', {0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10}}, {'T', {0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04}},
    {'=', {0x00, 0x00, 0x1F, 0x00, 0x1F, 0x00, 0x00}}, {':', {0x00, 0x04, 0x00, 0x00, 0x04, 0x00, 0x00}},
    {'.', {0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C}}, {'s', {0x00, 0x00, 0x0F, 0x10, 0x0E, 0x01, 0x1E}},
    {' ', {0, 0, 0, 0, 0, 0, 0}},
};

void drawLabel(std::vector<uint8_t>& px, uint32_t stride, uint32_t x0, uint32_t y0, const std::string& text, uint32_t scale,
               uint32_t maxX, uint32_t maxY) {
    auto put = [&](uint32_t x, uint32_t y, uint8_t r, uint8_t g, uint8_t b) {
        if (x >= maxX || y >= maxY) return;
        uint8_t* p = &px[(static_cast<size_t>(y) * stride + x) * 4];
        p[0] = r; p[1] = g; p[2] = b; p[3] = 255;
    };
    const uint32_t pad = scale;
    const uint32_t width = static_cast<uint32_t>(text.size()) * 6 * scale + pad;
    for (uint32_t y = 0; y < 7 * scale + 2 * pad; ++y)
        for (uint32_t x = 0; x < width + pad; ++x) put(x0 + x, y0 + y, 0, 0, 0);
    uint32_t cx = x0 + pad;
    for (char ch : text) {
        const Glyph* g = nullptr;
        for (const Glyph& cand : kGlyphs) if (cand.c == ch) { g = &cand; break; }
        if (g) {
            for (uint32_t row = 0; row < 7; ++row)
                for (uint32_t col = 0; col < 5; ++col)
                    if (g->rows[row] & (0x10 >> col))
                        for (uint32_t dy = 0; dy < scale; ++dy)
                            for (uint32_t dx = 0; dx < scale; ++dx) put(cx + col * scale + dx, y0 + pad + row * scale + dy, 255, 255, 0);
        }
        cx += 6 * scale;
    }
}

}  // namespace

Result<void> ContactSheet::append(const Image& src, const std::string& label) {
    constexpr uint32_t gap = 4;
    if (next_ >= count_ || !src.width || !src.height || src.rgba.size() / 4 != uint64_t(src.width) * src.height)
        return makeError(err::IO_1, "invalid or unexpected contact sheet frame");
    if (!next_) {
        // Even one row of pixels per cell must fit the PNG encoder's filtered stream.
        if (count_ > (INT32_MAX / 2) / (96 * 4))
            return makeError(err::IO_1, "too many contact sheet frames");
        while (uint64_t(columns_) * columns_ < count_) ++columns_;
        cellWidth_ = std::clamp(1920u / columns_, 96u, 480u);
        const auto cellHeight = std::max<uint64_t>(1, uint64_t(cellWidth_) * src.height / src.width);
        const auto rows = (count_ + columns_ - 1) / columns_;
        grid_.width = columns_ * (cellWidth_ + gap) + gap;
        const auto height = rows * (cellHeight + gap) + gap;
        if (height > (INT32_MAX / 2) / (grid_.width * 4ull + 1))
            return makeError(err::IO_1, "contact sheet exceeds PNG size limit");
        cellHeight_ = static_cast<uint32_t>(cellHeight);
        grid_.height = static_cast<uint32_t>(height);
        grid_.rgba.assign(grid_.width * height * 4, 32);
    }
    const uint32_t ox = gap + static_cast<uint32_t>(next_ % columns_) * (cellWidth_ + gap);
    const uint32_t oy = gap + static_cast<uint32_t>(next_ / columns_) * (cellHeight_ + gap);
    for (uint32_t y = 0; y < cellHeight_; ++y) {
        const auto sy = uint64_t(y) * src.height / cellHeight_;
        for (uint32_t x = 0; x < cellWidth_; ++x) {
            const auto sx = uint64_t(x) * src.width / cellWidth_;
            std::memcpy(&grid_.rgba[((oy + y) * grid_.width + ox + x) * 4], &src.rgba[(sy * src.width + sx) * 4], 4);
        }
    }
    drawLabel(grid_.rgba, grid_.width, ox, oy, label, std::max(1u, cellWidth_ / 160), ox + cellWidth_,
              oy + cellHeight_);
    ++next_;
    return {};
}

Result<void> ContactSheet::write(const std::filesystem::path& out) const {
    if (!count_ || next_ != count_)
        return makeError(err::IO_1, "incomplete contact sheet");
    return writePng(out, grid_.width, grid_.height, grid_.rgba.data(), grid_.width * 4);
}

Result<void> writeContactSheet(const std::filesystem::path& out, const std::vector<ContactCell>& cells) {
    ContactSheet sheet(cells.size());
    for (size_t i = 0; i < cells.size(); ++i) {
        if (i % 32 == 0 && cells.size() > 32)
            log::info("image", "contact sheet: frame {} of {}", i + 1, cells.size());
        auto loaded = readPng(cells[i].png);
        if (!loaded)
            return loaded.error();
        if (auto added = sheet.append(loaded.value(), cells[i].label); !added)
            return added;
    }
    return sheet.write(out);
}

}  // namespace nova
