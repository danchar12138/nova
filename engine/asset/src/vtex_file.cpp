// NVT1 virtual texture container: pyramid arithmetic, the reader and the baker (Q9, ADR 0032).

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <format>

#include "nova/asset/bcn.h"
#include "nova/asset/image.h"
#include "nova/asset/vtex.h"

namespace nova::asset {
namespace {

constexpr uint32_t kMagic = 0x3154564e;   // "NVT1"
constexpr uint32_t kVersion = 3;   // 2: pages stored with a 768 byte row pitch, 3: normal maps are BC5 (512 byte row pitch)
constexpr uint64_t kHeaderBytes = 64;

struct Header {
    uint32_t magic = kMagic;
    uint32_t version = kVersion;
    uint32_t textureCount = 0;
    uint32_t reserved[13] = {};
};
static_assert(sizeof(Header) == kHeaderBytes);

bool isPow2(uint32_t v) { return v != 0 && (v & (v - 1)) == 0; }

}  // namespace

uint32_t vtPagedLevels(uint32_t width, uint32_t height) {
    uint32_t m = std::min(width, height), n = 0;
    while (m >= kVtInterior) {
        ++n;
        m >>= 1;
    }
    return n;
}

uint32_t vtLevelPagesX(uint32_t width, uint32_t level) { return std::max(1u, (std::max(1u, width >> level) + kVtInterior - 1) / kVtInterior); }

static uint32_t levelPagesY(uint32_t height, uint32_t level) { return std::max(1u, (std::max(1u, height >> level) + kVtInterior - 1) / kVtInterior); }

uint32_t vtLevelStart(uint32_t width, uint32_t height, uint32_t level) {
    uint32_t start = 0;
    for (uint32_t l = 0; l < level; ++l) start += vtLevelPagesX(width, l) * levelPagesY(height, l);
    return start;
}

uint32_t vtPageTotal(uint32_t width, uint32_t height) { return vtLevelStart(width, height, vtPagedLevels(width, height)); }

Result<std::shared_ptr<VtFile>> VtFile::open(const std::filesystem::path& path) {
    auto file = std::shared_ptr<VtFile>(new VtFile());
    file->path_ = path;
    file->file_.open(path, std::ios::binary);
    if (!file->file_) return makeError(err::IO_1, "cannot open the virtual texture container " + path.string());
    Header h;
    file->file_.read(reinterpret_cast<char*>(&h), sizeof(h));
    if (!file->file_ || h.magic != kMagic || h.version != kVersion) return makeError(err::ASSET_3, path.string() + " is not a virtual texture container of this version");
    file->textures_.resize(h.textureCount);
    if (h.textureCount > 0) file->file_.read(reinterpret_cast<char*>(file->textures_.data()), static_cast<std::streamsize>(h.textureCount * sizeof(VtTexture)));
    if (!file->file_) return makeError(err::ASSET_3, path.string() + ": the directory is truncated");
    return file;
}

uint64_t VtFile::pageOffset(uint32_t index, uint32_t level, uint32_t x, uint32_t y) const {
    const VtTexture& t = textures_[index];
    const uint32_t page = vtLevelStart(t.width, t.height, level) + y * vtLevelPagesX(t.width, level) + x;
    return t.pageOffset + static_cast<uint64_t>(page) * vtPageBytes(t.flags);
}

Result<void> VtFile::readPage(uint32_t index, uint32_t level, uint32_t x, uint32_t y, uint8_t* out) {
    if (index >= textures_.size()) return makeError(err::ASSET_1, "virtual texture index out of range");
    const VtTexture& t = textures_[index];
    if (level >= t.pagedLevels || x >= vtLevelPagesX(t.width, level) || y >= levelPagesY(t.height, level)) return makeError(err::ASSET_1, "virtual texture page out of range");
    const uint64_t offset = pageOffset(index, level, x, y);
    std::lock_guard lock(mutex_);
    file_.clear();
    file_.seekg(static_cast<std::streamoff>(offset));
    file_.read(reinterpret_cast<char*>(out), vtPageBytes(t.flags));
    if (!file_) return makeError(err::IO_1, "reading a virtual texture page failed: " + path_.string());
    return {};
}

Result<void> VtFile::readTail(uint32_t index, uint8_t* out) {
    if (index >= textures_.size()) return makeError(err::ASSET_1, "virtual texture index out of range");
    std::lock_guard lock(mutex_);
    file_.clear();
    file_.seekg(static_cast<std::streamoff>(textures_[index].tailOffset));
    file_.read(reinterpret_cast<char*>(out), vtTailBytes(textures_[index].flags));
    if (!file_) return makeError(err::IO_1, "reading a virtual texture tail failed: " + path_.string());
    return {};
}

namespace {

float srgbToLinear(float c) { return c <= 0.04045f ? c / 12.92f : std::pow((c + 0.055f) / 1.055f, 2.4f); }
float linearToSrgb(float c) { return c <= 0.0031308f ? c * 12.92f : 1.055f * std::pow(c, 1.0f / 2.4f) - 0.055f; }

/// Area average of an RGBA8 image down to kVtTailSize square (sRGB colour is averaged in linear light, alpha as is).
std::vector<uint8_t> resampleTail(const uint8_t* src, uint32_t w, uint32_t h, bool srgb) {
    const uint32_t n = kVtTailSize;
    std::vector<uint8_t> out(static_cast<size_t>(n) * n * 4);
    const uint32_t bx = std::max(1u, w / n), by = std::max(1u, h / n);
    static float lut[256];
    static bool lutReady = false;
    if (!lutReady) {
        for (int i = 0; i < 256; ++i) lut[i] = srgbToLinear(static_cast<float>(i) / 255.0f);
        lutReady = true;
    }
    for (uint32_t y = 0; y < n; ++y) {
        for (uint32_t x = 0; x < n; ++x) {
            float acc[4] = {0, 0, 0, 0};
            for (uint32_t j = 0; j < by; ++j) {
                for (uint32_t i = 0; i < bx; ++i) {
                    const uint8_t* p = src + (static_cast<size_t>(std::min(h - 1, y * by + j)) * w + std::min(w - 1, x * bx + i)) * 4;
                    for (int c = 0; c < 3; ++c) acc[c] += srgb ? lut[p[c]] : static_cast<float>(p[c]);
                    acc[3] += p[3];
                }
            }
            const float inv = 1.0f / static_cast<float>(bx * by);
            uint8_t* o = out.data() + (static_cast<size_t>(y) * n + x) * 4;
            for (int c = 0; c < 3; ++c) {
                const float v = acc[c] * inv;
                o[c] = static_cast<uint8_t>(std::clamp(srgb ? linearToSrgb(v) * 255.0f + 0.5f : v + 0.5f, 0.0f, 255.0f));
            }
            o[3] = static_cast<uint8_t>(std::clamp(acc[3] * inv + 0.5f, 0.0f, 255.0f));
        }
    }
    return out;
}

std::vector<uint8_t> chainFor(TextureUse use, const uint8_t* rgba, uint32_t w, uint32_t h, bool srgb, uint32_t* levels) {
    return use == TextureUse::Normal ? buildMipChainNormalRgba8(rgba, w, h, levels) : buildMipChainRgba8(rgba, w, h, srgb, levels);
}

}  // namespace

Result<void> bakeVtContainer(const std::filesystem::path& path, std::vector<VtBakeTexture> textures, int quality) {
    std::error_code ec;
    std::filesystem::create_directories(path.parent_path(), ec);
    const std::filesystem::path tmp = path.string() + ".tmp";
    std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
    if (!out) return makeError(err::IO_1, "cannot write " + tmp.string());
    Header header;
    header.textureCount = static_cast<uint32_t>(textures.size());
    out.write(reinterpret_cast<const char*>(&header), sizeof(header));
    std::vector<VtTexture> directory(textures.size());
    out.write(reinterpret_cast<const char*>(directory.data()), static_cast<std::streamsize>(directory.size() * sizeof(VtTexture)));
    BcOptions bc;
    bc.quality = std::clamp(quality, 0, 2);

    for (size_t index = 0; index < textures.size(); ++index) {
        VtBakeTexture& t = textures[index];
        if (!isPow2(t.width) || !isPow2(t.height) || t.width < kVtInterior || t.height < kVtInterior || t.width > 32768 || t.height > 32768) {
            out.close();
            std::filesystem::remove(tmp, ec);
            return makeError(err::ASSET_1, std::format("virtual texture {}: the size {}x{} is not a power of two between 128 and 32768", index, t.width, t.height));
        }
        auto pixels = t.pixels();
        if (!pixels) {
            out.close();
            std::filesystem::remove(tmp, ec);
            return pixels.error();
        }
        std::vector<uint8_t> rgba = pixels.takeValue();
        if (rgba.size() != static_cast<size_t>(t.width) * t.height * 4) {
            out.close();
            std::filesystem::remove(tmp, ec);
            return makeError(err::ASSET_1, std::format("virtual texture {}: the pixel data has {} bytes, {}x{}x4 expected", index, rgba.size(), t.width, t.height));
        }
        if (t.use == TextureUse::Normal) t.flags |= kVtFlagBc5;   // normal maps are two channel BC5 (better than BC7 for them, half the memory); the shader rebuilds z
        const bool srgb = (t.flags & kVtFlagSrgb) != 0, wrap = (t.flags & kVtFlagWrap) != 0, bc5 = (t.flags & kVtFlagBc5) != 0;
        const BcFormat format = bc5 ? BcFormat::Bc5 : BcFormat::Bc7;
        const uint32_t blockBytes = 16, rowPitch = vtRowPitch(t.flags), pageBytes = vtPageBytes(t.flags), tailBytes = vtTailBytes(t.flags);
        uint32_t levels = 1;
        std::vector<uint8_t> chain = chainFor(t.use, rgba.data(), t.width, t.height, srgb, &levels);
        rgba = {};
        const uint32_t paged = vtPagedLevels(t.width, t.height);
        std::vector<size_t> levelOffset(levels + 1, 0);
        for (uint32_t l = 0; l < levels; ++l) levelOffset[l + 1] = levelOffset[l] + static_cast<size_t>(std::max(1u, t.width >> l)) * std::max(1u, t.height >> l) * 4;

        VtTexture& d = directory[index];
        d.width = t.width;
        d.height = t.height;
        d.flags = t.flags;
        d.pagedLevels = paged;
        d.pageCount = vtPageTotal(t.width, t.height);

        // The tail: the first level below the pages, as a 64 x 64 texture with its own chain.
        {
            const uint32_t tw = std::max(1u, t.width >> paged), th = std::max(1u, t.height >> paged);
            const uint32_t srcLevel = std::min(paged, levels - 1);
            std::vector<uint8_t> small = resampleTail(chain.data() + levelOffset[srcLevel], std::max(1u, t.width >> srcLevel), std::max(1u, t.height >> srcLevel), srgb);
            (void)tw;
            (void)th;
            uint32_t tailLevels = 1;
            std::vector<uint8_t> tailChain = chainFor(t.use, small.data(), kVtTailSize, kVtTailSize, srgb, &tailLevels);
            std::vector<uint8_t> tailBlocks = bcEncodeChain(format, tailChain.data(), kVtTailSize, kVtTailSize, tailLevels, bc);
            if (tailBlocks.size() != tailBytes) {
                out.close();
                std::filesystem::remove(tmp, ec);
                return makeError(err::ASSET_1, std::format("virtual texture tail has {} bytes, {} expected", tailBlocks.size(), tailBytes));
            }
            d.tailOffset = static_cast<uint64_t>(out.tellp());
            out.write(reinterpret_cast<const char*>(tailBlocks.data()), static_cast<std::streamsize>(tailBlocks.size()));
        }

        d.pageOffset = static_cast<uint64_t>(out.tellp());
        std::vector<uint8_t> tile(pageBytes, 0);
        for (uint32_t l = 0; l < paged; ++l) {
            const uint32_t lw = std::max(1u, t.width >> l), lh = std::max(1u, t.height >> l);
            const uint32_t bw = lw / 4, bh = lh / 4;
            std::vector<uint8_t> blocks(static_cast<size_t>(bw) * bh * blockBytes);
            bcEncodeLevel(format, chain.data() + levelOffset[l], lw, lh, blocks.data(), bc);
            const uint32_t px = vtLevelPagesX(t.width, l), py = levelPagesY(t.height, l);
            for (uint32_t y = 0; y < py; ++y) {
                for (uint32_t x = 0; x < px; ++x) {
                    const int64_t bx0 = static_cast<int64_t>(x) * (kVtInterior / 4) - kVtBorder / 4;
                    const int64_t by0 = static_cast<int64_t>(y) * (kVtInterior / 4) - kVtBorder / 4;
                    for (uint32_t j = 0; j < kVtTileBlocks; ++j) {
                        int64_t sy = by0 + j;
                        sy = wrap ? ((sy % bh) + bh) % bh : std::clamp<int64_t>(sy, 0, bh - 1);
                        uint8_t* dst = tile.data() + static_cast<size_t>(j) * rowPitch;
                        for (uint32_t i = 0; i < kVtTileBlocks; ++i) {
                            int64_t sx = bx0 + i;
                            sx = wrap ? ((sx % bw) + bw) % bw : std::clamp<int64_t>(sx, 0, bw - 1);
                            std::memcpy(dst + static_cast<size_t>(i) * blockBytes, blocks.data() + (static_cast<size_t>(sy) * bw + sx) * blockBytes, blockBytes);
                        }
                    }
                    out.write(reinterpret_cast<const char*>(tile.data()), pageBytes);
                }
            }
        }
        if (!out) {
            out.close();
            std::filesystem::remove(tmp, ec);
            return makeError(err::IO_1, "writing " + tmp.string() + " failed (disk full?)");
        }
    }
    out.seekp(static_cast<std::streamoff>(sizeof(Header)));
    out.write(reinterpret_cast<const char*>(directory.data()), static_cast<std::streamsize>(directory.size() * sizeof(VtTexture)));
    out.close();
    if (!out) return makeError(err::IO_1, "writing " + tmp.string() + " failed");
    std::filesystem::rename(tmp, path, ec);
    if (ec) return makeError(err::IO_1, "cannot move " + tmp.string() + " to " + path.string() + ": " + ec.message());
    return {};
}

}  // namespace nova::asset
