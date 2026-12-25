// glTF 2.0 importer and baker. See include/nova/asset/cook.h for the output format.

#include <meshoptimizer.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <format>
#include <fstream>
#include <functional>
#include <limits>
#include <map>
#include <nlohmann/json.hpp>
#include <optional>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string_view>

#include "nova/asset/cook.h"
#include "nova/asset/image.h"
#include "nova/asset/texture_cook.h"
#include "nova/core/log.h"
#include "vertex_half.h"

namespace nova::asset {
namespace {

namespace fs = std::filesystem;
using json = nlohmann::json;

fs::path pathFromUtf8(const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); }

constexpr uint32_t kVertexFloats = 16;  // position 3, normal 3, uv0 2, tangent 4, uv1 2, packed color 2

// ---- file helpers ---------------------------------------------------------------------------------------------------

bool readFileBytes(const fs::path& path, std::vector<uint8_t>& out) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return false;
    out.assign((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    return true;
}

std::string percentDecode(const std::string& s) {
    std::string out;
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '%' && i + 2 < s.size() + 0 && std::isxdigit(static_cast<unsigned char>(s[i + 1])) && std::isxdigit(static_cast<unsigned char>(s[i + 2]))) {
            out.push_back(static_cast<char>(std::stoi(s.substr(i + 1, 2), nullptr, 16)));
            i += 2;
        } else {
            out.push_back(s[i]);
        }
    }
    return out;
}

bool decodeBase64(const std::string& text, std::vector<uint8_t>& out) {
    static const std::string chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    uint32_t buffer = 0;
    int bits = 0;
    for (char c : text) {
        if (c == '=') break;
        const size_t v = chars.find(c);
        if (v == std::string::npos) continue;
        buffer = (buffer << 6) | static_cast<uint32_t>(v);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push_back(static_cast<uint8_t>((buffer >> bits) & 0xff));
        }
    }
    return true;
}

// ---- glTF document ---------------------------------------------------------------------------------------------------

// Use the same JSON chunk and URI set for cooking, cache lookups and model reloads. A GLB can
// still reference external buffers and images. Hashing does not need another copy of its BIN chunk.
json modelJson(const std::vector<uint8_t>& file, std::vector<uint8_t>* binary = nullptr) {
    if (file.size() < 12 || std::memcmp(file.data(), "glTF", 4) != 0) return json::parse(file.begin(), file.end());
    size_t pos = 12;
    std::string_view text;
    while (pos + 8 <= file.size()) {
        uint32_t length = 0, type = 0;
        std::memcpy(&length, file.data() + pos, 4);
        std::memcpy(&type, file.data() + pos + 4, 4);
        pos += 8;
        if (length > file.size() - pos) break;
        if (type == 0x4E4F534A) text = std::string_view(reinterpret_cast<const char*>(file.data() + pos), length);
        else if (binary && type == 0x004E4942) binary->assign(file.data() + pos, file.data() + pos + length);
        pos += length;
    }
    return json::parse(text);
}

std::set<std::string> externalUris(const json& root) {
    std::set<std::string> uris;
    for (const char* key : {"buffers", "images"}) {
        const auto entries = root.find(key);
        if (entries == root.end()) continue;
        for (const json& entry : *entries) {
            const auto field = entry.find("uri");
            if (field == entry.end() || !field->is_string()) continue;
            const auto& uri = field->get_ref<const std::string&>();
            if (!uri.empty() && !uri.starts_with("data:")) uris.insert(uri);
        }
    }
    return uris;
}

struct Document {
    json root;
    fs::path dir;
    std::vector<std::vector<uint8_t>> buffers;
    std::vector<CookFinding>* findings = nullptr;
    std::set<std::string> warnedExtensions;   // unsupported extensions already reported (one finding per extension)

    void warn(const std::string& code, const std::string& where, const std::string& message) {
        findings->push_back({"warning", code, where, message});
    }
};

Result<void> loadBuffers(Document& doc, const std::vector<uint8_t>& glbBinary) {
    const json& buffers = doc.root.value("buffers", json::array());
    for (size_t i = 0; i < buffers.size(); ++i) {
        const json& b = buffers[i];
        std::vector<uint8_t> data;
        if (!b.contains("uri")) {
            data = glbBinary;
        } else {
            const std::string uri = b["uri"].get<std::string>();
            if (uri.rfind("data:", 0) == 0) {
                const size_t comma = uri.find(',');
                if (comma == std::string::npos) return makeError(err::ASSET_1, std::format("buffer {}: malformed data URI", i));
                decodeBase64(uri.substr(comma + 1), data);
            } else if (!readFileBytes(doc.dir / pathFromUtf8(percentDecode(uri)), data)) {
                return makeError(err::ASSET_1, std::format("buffer {}: cannot read '{}'", i, uri));
            }
        }
        doc.buffers.push_back(std::move(data));
    }
    return {};
}

struct BufferViewData {
    const uint8_t* data = nullptr;
    size_t size = 0;
    size_t stride = 0;
};

BufferViewData bufferView(Document& doc, int index) {
    if (index < 0 || !doc.root.contains("bufferViews") ||
        static_cast<size_t>(index) >= doc.root.at("bufferViews").size())
        return {};
    const json& v = doc.root.at("bufferViews").at(static_cast<size_t>(index));
    const size_t buffer = v["buffer"].get<size_t>();
    const size_t offset = v.value("byteOffset", size_t(0));
    BufferViewData out;
    if (buffer >= doc.buffers.size() || offset > doc.buffers[buffer].size()) return out;
    out.data = doc.buffers[buffer].data() + offset;
    out.size = std::min(v["byteLength"].get<size_t>(), doc.buffers[buffer].size() - offset);
    out.stride = v.value("byteStride", size_t(0));
    return out;
}

size_t componentSize(int type) {
    switch (type) {
        case 5120: case 5121: return 1;
        case 5122: case 5123: return 2;
        default: return 4;
    }
}

size_t typeCount(const std::string& t) {
    if (t == "SCALAR") return 1;
    if (t == "VEC2") return 2;
    if (t == "VEC3") return 3;
    if (t == "VEC4") return 4;
    if (t == "MAT2") return 4;
    if (t == "MAT3") return 9;
    if (t == "MAT4")
        return 16;
    return 0;
}

bool unsignedIndex(int type) {
    return type == 5121 || type == 5123 || type == 5125;
}

uint32_t indexValue(const uint8_t* p, int type) {
    uint32_t value = 0;
    std::memcpy(&value, p, componentSize(type));
    return value;
}

// Read the interleaved base once, then overwrite complete elements in strictly increasing index order.
// Values use the same conversion for both paths. An absent base starts at zero.
template <class Write>
void readElements(Document& doc, int index, const json& a, size_t count, size_t bytes, Write write) {
    auto fail = [&](const char* detail) { return std::runtime_error(std::format("accessor {}: {}", index, detail)); };
    auto rows = [&](const json& part, size_t n, size_t width, bool packed) {
        const auto view = part.value("bufferView", size_t(-1));
        if (view > INT32_MAX)
            throw fail("invalid bufferView");
        auto v = bufferView(doc, static_cast<int>(view));
        const auto offset = part.value("byteOffset", size_t{});
        if (packed && v.stride)
            throw fail("sparse bufferView must be tightly packed");
        if (!v.stride)
            v.stride = width;
        if (!v.data || v.stride < width || offset > v.size || width > v.size - offset ||
            n - 1 > (v.size - offset - width) / v.stride)
            throw fail("invalid bufferView, byteOffset, byteStride or element range");
        v.data += offset;
        return v;
    };
    if (a.contains("bufferView")) {
        const auto base = rows(a, count, bytes, false);
        for (size_t i = 0; i < count; ++i) write(i, base.data + i * base.stride);
    }
    if (!a.contains("sparse"))
        return;
    const auto& sparse = a.at("sparse");
    const auto n = sparse.value("count", size_t{});
    if (!n || n > count || !sparse.contains("indices") || !sparse.contains("values"))
        throw fail("invalid sparse count, indices or values");
    const auto& indices = sparse.at("indices");
    const int type = indices.value("componentType", 0);
    if (!unsignedIndex(type))
        throw fail("sparse indices must be unsigned bytes, shorts or ints");
    const auto ids = rows(indices, n, componentSize(type), true);
    const auto values = rows(sparse.at("values"), n, bytes, true);
    uint32_t prev = 0;
    for (size_t i = 0; i < n; ++i) {
        const auto id = indexValue(ids.data + i * ids.stride, type);
        if (id >= count || (i && id <= prev))
            throw fail("sparse indices must be strictly increasing and within the accessor");
        write(id, values.data + i * values.stride);
        prev = id;
    }
}

bool readAccessorFloats(Document& doc, int index, std::vector<float>& out, size_t& components) {
    const auto& a = doc.root.at("accessors").at(static_cast<size_t>(index));
    const auto count = a.at("count").get<size_t>();
    components = typeCount(a.at("type").get<std::string>());
    const int ctype = a.at("componentType").get<int>();
    if (!components || !count || count > UINT32_MAX / components || ctype < 5120 || ctype > 5126 || ctype == 5124)
        return false;
    const auto csize = componentSize(ctype);
    const bool normalized = a.value("normalized", false);
    out.assign(count * components, 0.0f);
    readElements(doc, index, a, count, csize * components, [&](size_t i, const uint8_t* p) {
        for (size_t c = 0; c < components; ++c) {
            const uint8_t* q = p + c * csize;
            float f = 0;
            switch (ctype) {
                case 5120: {
                    int8_t x;
                    std::memcpy(&x, q, 1);
                    f = normalized ? std::max(x / 127.0f, -1.0f) : static_cast<float>(x);
                    break;
                }
                case 5121: {
                    uint8_t x = *q;
                    f = normalized ? x / 255.0f : static_cast<float>(x);
                    break;
                }
                case 5122: {
                    int16_t x;
                    std::memcpy(&x, q, 2);
                    f = normalized ? std::max(x / 32767.0f, -1.0f) : static_cast<float>(x);
                    break;
                }
                case 5123: {
                    uint16_t x;
                    std::memcpy(&x, q, 2);
                    f = normalized ? x / 65535.0f : static_cast<float>(x);
                    break;
                }
                case 5125: {
                    uint32_t x;
                    std::memcpy(&x, q, 4);
                    f = static_cast<float>(x);
                    break;
                }
                default:
                    std::memcpy(&f, q, 4);
                    break;
            }
            out[i * components + c] = f;
        }
    });
    return true;
}

bool readIndices(Document& doc, int index, std::vector<uint32_t>& out) {
    const auto& a = doc.root.at("accessors").at(static_cast<size_t>(index));
    const auto count = a.at("count").get<size_t>();
    const int type = a.at("componentType").get<int>();
    if (!count || count > UINT32_MAX || !unsignedIndex(type) || a.value("type", std::string{}) != "SCALAR" ||
        a.value("normalized", false))
        throw std::runtime_error(std::format("accessor {}: expected unsigned scalar triangle indices", index));
    out.assign(count, 0);
    readElements(doc, index, a, count, componentSize(type),
                 [&](size_t i, const uint8_t* p) { out[i] = indexValue(p, type); });
    return true;
}

// ---- output blob --------------------------------------------------------------------------------------------------------

struct Blob {
    std::vector<uint8_t> data;
    uint64_t append(const void* bytes, size_t size, size_t align = 16) {
        while (data.size() % align) data.push_back(0);
        const uint64_t offset = data.size();
        const auto* p = static_cast<const uint8_t*>(bytes);
        data.insert(data.end(), p, p + size);
        return offset;
    }
};

// ---- textures --------------------------------------------------------------------------------------------------------------

struct TextureSampling {
    std::string wrapS = "repeat", wrapT = "repeat", magFilter = "linear", minFilter = "linear", mipFilter = "linear";
    bool mipmaps = true;
    bool valid = true;
    bool operator==(const TextureSampling&) const = default;
};

struct BakedTexture : TextureSampling {
    std::string name;
    uint32_t width = 0, height = 0, mips = 1;
    bool srgb = false;
    uint64_t offset = 0, size = 0;
    std::string format = "rgba8";   // "rgba8", "bc7", "bc5" or "bc4": the blob holds the whole mip chain in that format
};

// Preserve the authored resolution, sampler, color space and placement of each input.
// Share the same mapping for compression decisions and the actual material bindings.
struct LayerTexture {
    const char* extension;
    const char* input;
    const char* slot;
    TextureUse use;

    const json* find(const json& material) const {
        if (!material.contains("extensions"))
            return nullptr;
        const auto& extensions = material["extensions"];
        if (!extensions.contains(extension) || !extensions[extension].contains(input))
            return nullptr;
        return &extensions[extension][input];
    }
};
constexpr LayerTexture layerTextures[] = {
    {"KHR_materials_clearcoat", "clearcoatTexture", "coat", TextureUse::Data},
    {"KHR_materials_clearcoat", "clearcoatRoughnessTexture", "coatRoughness", TextureUse::Data},
    {"KHR_materials_clearcoat", "clearcoatNormalTexture", "coatNormal", TextureUse::Normal},
    {"KHR_materials_transmission", "transmissionTexture", "transmission", TextureUse::Data},
    {"KHR_materials_iridescence", "iridescenceTexture", "iridescence", TextureUse::Data},
    {"KHR_materials_specular", "specularTexture", "specular", TextureUse::Data},
    {"KHR_materials_sheen", "sheenColorTexture", "sheenColor", TextureUse::Color},
    {"KHR_materials_sheen", "sheenRoughnessTexture", "sheenRoughness", TextureUse::Data},
    {"KHR_materials_anisotropy", "anisotropyTexture", "anisotropy", TextureUse::Data},
};

struct TextureBaker {
    Document& doc;
    Blob& blob;
    std::vector<BakedTexture> baked;
    std::map<std::tuple<int, bool, int, int>, int> cache;   // (image, srgb, sampler, use) -> baked index
    std::map<int, DecodedImage> decoded;                // image index -> decoded RGBA8
    bool compress = true;                                // CookOptions::compressTextures
    std::map<int, uint32_t> usage;                       // image index -> bit set of the TextureUse values its slots need

    // Check before narrowing JSON numbers. Fractional and overflowing values must not alias valid enums or indices.
    static bool nonnegativeInt(const json& value, int& result) {
        if (!value.is_number()) return false;
        const double number = value.get<double>();
        if (!std::isfinite(number) || number < 0 || number > std::numeric_limits<int>::max() || std::floor(number) != number) return false;
        result = static_cast<int>(number);
        return true;
    }

    // -1 denotes an absent optional sampler. -2 denotes an explicitly invalid reference.
    static int samplerOf(const json& texture) {
        if (!texture.contains("sampler")) return -1;
        int index = -2;
        return nonnegativeInt(texture["sampler"], index) ? index : -2;
    }

    int sourceOf(int textureIndex) const {
        const json& textures = doc.root.value("textures", json::array());
        if (textureIndex < 0 || static_cast<size_t>(textureIndex) >= textures.size()) return -1;
        const json& t = textures[static_cast<size_t>(textureIndex)];
        int source = t.value("source", -1);
        if (source < 0 && t.contains("extensions")) {
            for (const char* ext : {"KHR_texture_basisu", "EXT_texture_webp", "EXT_texture_avif"}) {
                if (t["extensions"].contains(ext)) source = t["extensions"][ext].value("source", -1);
            }
        }
        return source;
    }

    /// Records which kinds of slot read each image, so that an image only becomes BC5 (normals) or BC4 (masks) when every slot that reads it can use it.
    void scanUsage() {
        for (const json& m : doc.root.value("materials", json::array())) {
            auto note = [&](const json& info, TextureUse use) {
                if (!info.is_object() || !info.contains("index")) return;
                if (const int source = sourceOf(info["index"].get<int>()); source >= 0) usage[source] |= 1u << static_cast<unsigned>(use);
            };
            const json pbr = m.value("pbrMetallicRoughness", json::object());
            if (pbr.contains("baseColorTexture")) note(pbr["baseColorTexture"], TextureUse::Color);
            if (pbr.contains("metallicRoughnessTexture")) note(pbr["metallicRoughnessTexture"], TextureUse::Data);
            for (const auto& binding : layerTextures) {
                if (const auto* info = binding.find(m))
                    note(*info, binding.use);
            }
            if (m.contains("normalTexture")) note(m["normalTexture"], TextureUse::Normal);
            if (m.contains("occlusionTexture")) note(m["occlusionTexture"], TextureUse::Mask);
            if (m.contains("emissiveTexture")) note(m["emissiveTexture"], TextureUse::Color);
        }
    }

    /// Decodes image `source` once (RGBA8); nullptr when it is missing or broken (a warning is recorded).
    const DecodedImage* loadImage(int source) {
        auto img = decoded.find(source);
        if (img == decoded.end()) {
            const json& images = doc.root.value("images", json::array());
            if (static_cast<size_t>(source) >= images.size()) return nullptr;
            const json& im = images[static_cast<size_t>(source)];
            std::vector<uint8_t> bytes;
            std::string name = im.value("name", "image " + std::to_string(source));
            if (im.contains("uri")) {
                const std::string uri = im["uri"].get<std::string>();
                if (uri.rfind("data:", 0) == 0) {
                    const size_t comma = uri.find(',');
                    if (comma != std::string::npos) decodeBase64(uri.substr(comma + 1), bytes);
                } else {
                    name = uri;
                    if (!readFileBytes(doc.dir / pathFromUtf8(percentDecode(uri)), bytes)) {
                        doc.warn("missing-texture", name, "texture file not found: " + uri);
                        return nullptr;
                    }
                }
            } else if (im.contains("bufferView")) {
                const BufferViewData v = bufferView(doc, im["bufferView"].get<int>());
                if (v.data) bytes.assign(v.data, v.data + v.size);
            }
            auto decodedImage = decodeImageMemory(bytes, name);
            if (!decodedImage) {
                doc.warn("bad-texture", name, decodedImage.error().message);
                return nullptr;
            }
            img = decoded.emplace(source, decodedImage.takeValue()).first;
        }
        return &img->second;
    }

    // Returns the baked texture index for glTF texture `textureIndex`, or -1.
    int get(int textureIndex, bool srgb, TextureUse use = TextureUse::Data) {
        const json& textures = doc.root.value("textures", json::array());
        if (textureIndex < 0 || static_cast<size_t>(textureIndex) >= textures.size()) return -1;
        const json& t = textures[static_cast<size_t>(textureIndex)];
        int source = t.value("source", -1);
        if (source < 0 && t.contains("extensions")) {
            for (const char* ext : {"KHR_texture_basisu", "EXT_texture_webp", "EXT_texture_avif"}) {
                if (t["extensions"].contains(ext)) source = t["extensions"][ext].value("source", -1);
            }
        }
        if (source < 0) return -1;
        const int sampler = samplerOf(t);
        // Normal maps and masks only get their single-purpose format when no other slot reads the same image.
        if ((use == TextureUse::Normal || use == TextureUse::Mask) && usage[source] != (1u << static_cast<unsigned>(use))) use = TextureUse::Data;
        const auto key = std::make_tuple(source, srgb, sampler, static_cast<int>(use));
        if (auto it = cache.find(key); it != cache.end()) return it->second;

        const DecodedImage* decodedPtr = loadImage(source);
        if (!decodedPtr) return -1;
        const DecodedImage& image = *decodedPtr;
        const std::string imageName = doc.root["images"][static_cast<size_t>(source)].value("name", doc.root["images"][static_cast<size_t>(source)].value("uri", "image " + std::to_string(source)));
        const int index = bake(image, imageName, srgb, use, sampler);
        if (index >= 0) cache[key] = index;
        return index;
    }

    TextureSampling sampling(int sampler) const {
        TextureSampling out;
        if (sampler == -1) return out;
        const auto table = doc.root.find("samplers");
        if (sampler < 0 || table == doc.root.end() || !table->is_array() || size_t(sampler) >= table->size()) {
            out.valid = false;
            return out;
        }
        const auto& smp = (*table)[size_t(sampler)];
        if (!smp.is_object()) {
            out.valid = false;
            return out;
        }
        auto mode = [&](const char* field, int fallback) {
            if (!smp.contains(field)) return fallback;
            int result = 0;
            if (!nonnegativeInt(smp[field], result)) out.valid = false;
            return result;
        };
        auto wrap = [&](int w) {
            if (w != 33071 && w != 33648 && w != 10497) out.valid = false;
            return w == 33071 ? "clamp" : w == 33648 ? "mirror" : "repeat";
        };
        out.wrapS = wrap(mode("wrapS", 10497));
        out.wrapT = wrap(mode("wrapT", 10497));
        const int min = mode("minFilter", 9987), mag = mode("magFilter", 9729);
        out.magFilter = mag == 9728 ? "nearest" : "linear";
        out.minFilter = min == 9728 || min == 9984 || min == 9986 ? "nearest" : "linear";
        out.mipFilter = min == 9984 || min == 9985 ? "nearest" : "linear";
        out.mipmaps = min != 9728 && min != 9729;
        out.valid = out.valid && (mag == 9728 || mag == 9729) && (min == 9728 || min == 9729 || (min >= 9984 && min <= 9987));
        return out;
    }

    /// Cooks `image` (mips, BC format) into the blob and records it with the wrap and filter modes of glTF sampler `sampler`; -1 on failure.
    int bake(const DecodedImage& image, const std::string& name, bool srgb, TextureUse use, int sampler) {
        BakedTexture bt;
        bt.name = name;
        bt.width = image.width;
        bt.height = image.height;
        bt.srgb = srgb;
        static_cast<TextureSampling&>(bt) = sampling(sampler);
        if (!bt.valid) {
            doc.warn("bad-texture", name, "invalid sampler reference, filter or wrap mode, texture is not imported");
            return -1;
        }
        TextureCookRequest request;
        request.use = (use == TextureUse::Mask && !imageIsGray(image)) ? TextureUse::Data : use;
        request.srgb = srgb;
        request.format = compress ? "auto" : "rgba8";
        auto cooked = cookTexture(image, request);
        if (!cooked) {
            doc.warn("bad-texture", bt.name, cooked.error().message);
            return -1;
        }
        bt.mips = bt.mipmaps ? cooked.value().levels : 1;
        bt.format = cooked.value().format;
        BcFormat bc{};
        bt.size = bt.mipmaps ? cooked.value().data.size() : bcFromName(bt.format, bc) ? bcLevelBytes(bc, bt.width, bt.height) : size_t(bt.width) * bt.height * 4;
        bt.offset = blob.append(cooked.value().data.data(), bt.size);
        baked.push_back(std::move(bt));
        return static_cast<int>(baked.size() - 1);
    }

};

// ---- materials ---------------------------------------------------------------------------------------------------------------

/// The material slot record of baked texture `baked` read through glTF textureInfo `info` (texCoord and KHR_texture_transform).
json slotFrom(int baked, const json& info) {
    json slot = {{"texture", baked}, {"texCoord", info.value("texCoord", 0)}, {"uv", {1.0, 1.0, 0.0, 0.0}}};
    if (info.contains("extensions") && info["extensions"].contains("KHR_texture_transform")) {
        const json& tt = info["extensions"]["KHR_texture_transform"];
        const json scale = tt.value("scale", json::array({1.0, 1.0}));
        const json offset = tt.value("offset", json::array({0.0, 0.0}));
        slot["uv"] = {scale[0], scale[1], offset[0], offset[1]};
        // uv' = offset + R(rotation) * (scale * uv), applied by the shaders (MaterialData.uvRot); any angle works.
        const double rotation = tt.value("rotation", 0.0);
        if (rotation != 0.0) slot["rotation"] = rotation;
        if (tt.contains("texCoord")) slot["texCoord"] = tt["texCoord"];
    }
    return slot;
}

json textureSlot(Document& doc, TextureBaker& baker, const json& info, bool srgb, TextureUse use) {
    (void)doc;
    if (!info.is_object() || !info.contains("index")) return nullptr;
    const int baked = baker.get(info["index"].get<int>(), srgb, use);
    if (baked < 0) return nullptr;
    return slotFrom(baked, info);
}

// glTF extensions the cooker maps (material layers: see bakeMaterial; KHR_mesh_quantization is plain accessor decoding).
const std::set<std::string> kSupportedExtensions = {
    "KHR_materials_emissive_strength", "KHR_materials_ior", "KHR_materials_unlit", "KHR_materials_clearcoat", "KHR_materials_transmission",
    "KHR_materials_volume", "KHR_materials_sheen", "KHR_materials_specular", "KHR_materials_anisotropy", "KHR_materials_iridescence", "KHR_materials_dispersion",
    "KHR_texture_transform", "KHR_lights_punctual", "KHR_mesh_quantization"};

void warnUnsupportedExtension(Document& doc, const std::string& extension, const std::string& where) {
    if (!doc.warnedExtensions.insert(extension).second) return;
    doc.warn("unsupported-extension", where, "unsupported extension " + extension + ": it is ignored");
}

// A texture of a material extension: only the factor of the extension is imported, so tell the author about the texture.
void warnTexture(Document& doc, const std::string& material, const char* extension, const json& e, const char* key) {
    if (e.contains(key)) doc.warn("unsupported-extension", material, std::string("unsupported extension texture ") + extension + "." + key + ": only the factor is imported");
}

json bakeMaterial(Document& doc, TextureBaker& baker, const json& m, size_t index, double scale) {
    const std::string name = m.value("name", "material " + std::to_string(index));
    json out = {{"name", name}};
    const json pbr = m.value("pbrMetallicRoughness", json::object());
    out["baseColor"] = pbr.value("baseColorFactor", json::array({1.0, 1.0, 1.0, 1.0}));
    out["metallic"] = pbr.value("metallicFactor", 1.0);
    out["roughness"] = pbr.value("roughnessFactor", 1.0);
    out["emissive"] = m.value("emissiveFactor", json::array({0.0, 0.0, 0.0}));
    out["emissiveStrength"] = 1.0;
    out["alphaMode"] = m.value("alphaMode", "OPAQUE");
    out["alphaCutoff"] = m.value("alphaCutoff", 0.5);
    out["doubleSided"] = m.value("doubleSided", false);
    out["normalScale"] = m.value("normalTexture", json::object()).value("scale", 1.0);
    out["occlusionStrength"] = m.value("occlusionTexture", json::object()).value("strength", 1.0);
    out["ior"] = 1.5;
    out["unlit"] = false;
    out["coatWeight"] = 0.0;
    out["coatRoughness"] = 0.0;
    if (m.contains("extensions")) {
        const json& ext = m["extensions"];
        if (ext.contains("KHR_materials_emissive_strength")) out["emissiveStrength"] = ext["KHR_materials_emissive_strength"].value("emissiveStrength", 1.0);
        if (ext.contains("KHR_materials_ior")) out["ior"] = ext["KHR_materials_ior"].value("ior", 1.5);
        if (ext.contains("KHR_materials_unlit")) out["unlit"] = true;
        if (ext.contains("KHR_materials_clearcoat")) {
            out["coatWeight"] = ext["KHR_materials_clearcoat"].value("clearcoatFactor", 0.0);
            out["coatRoughness"] = ext["KHR_materials_clearcoat"].value("clearcoatRoughnessFactor", 0.0);
        }
        // Layer extensions: each becomes an optional object that lib/nova/assets/gltf.ts maps onto MeshPhysicalMaterial (and from there onto OpenPBR).
        // Factors are imported; the textures of clear coat, sheen, transmission, specular and iridescence are channel packed below (the others are reported).
        auto arrayOr = [](const json& e, const char* key, json fallback) { return e.contains(key) && e[key].is_array() ? e[key] : fallback; };
        if (ext.contains("KHR_materials_transmission")) {
            const json& e = ext["KHR_materials_transmission"];
            out["transmission"] = {{"factor", e.value("transmissionFactor", 0.0)}};
        }
        if (ext.contains("KHR_materials_volume")) {
            const json& e = ext["KHR_materials_volume"];
            // Lengths are in the model's units: scale them like the geometry. No attenuationDistance in the file means infinite (0 here).
            out["volume"] = {{"thickness", e.value("thicknessFactor", 0.0) * scale},
                             {"attenuationDistance", e.contains("attenuationDistance") ? e["attenuationDistance"].get<double>() * scale : 0.0},
                             {"attenuationColor", arrayOr(e, "attenuationColor", json::array({1.0, 1.0, 1.0}))}};
            warnTexture(doc, name, "KHR_materials_volume", e, "thicknessTexture");
        }
        if (ext.contains("KHR_materials_sheen")) {
            const json& e = ext["KHR_materials_sheen"];
            out["sheen"] = {{"color", arrayOr(e, "sheenColorFactor", json::array({0.0, 0.0, 0.0}))}, {"roughness", e.value("sheenRoughnessFactor", 0.0)}};
        }
        if (ext.contains("KHR_materials_specular")) {
            const json& e = ext["KHR_materials_specular"];
            out["specular"] = {{"factor", e.value("specularFactor", 1.0)}, {"color", arrayOr(e, "specularColorFactor", json::array({1.0, 1.0, 1.0}))}};
            warnTexture(doc, name, "KHR_materials_specular", e, "specularColorTexture");
        }
        if (ext.contains("KHR_materials_anisotropy")) {
            const json& e = ext["KHR_materials_anisotropy"];
            out["anisotropy"] = {{"strength", e.value("anisotropyStrength", 0.0)}, {"rotation", e.value("anisotropyRotation", 0.0)}};
        }
        if (ext.contains("KHR_materials_iridescence")) {
            const json& e = ext["KHR_materials_iridescence"];
            out["iridescence"] = {{"factor", e.value("iridescenceFactor", 0.0)}, {"ior", e.value("iridescenceIor", 1.3)},
                                  {"thicknessMin", e.value("iridescenceThicknessMinimum", 100.0)}, {"thicknessMax", e.value("iridescenceThicknessMaximum", 400.0)}};
            warnTexture(doc, name, "KHR_materials_iridescence", e, "iridescenceThicknessTexture");
        }
        if (ext.contains("KHR_materials_dispersion")) out["dispersion"] = ext["KHR_materials_dispersion"].value("dispersion", 0.0);
        // Everything else under "extensions" of a material has no mapping: say so instead of dropping it silently.
        for (auto it = ext.begin(); it != ext.end(); ++it) {
            if (!kSupportedExtensions.contains(it.key())) warnUnsupportedExtension(doc, it.key(), name);
        }
    }
    json slots = json::object();
    auto put = [&](const char* key, const json& info, bool srgb, TextureUse use) {
        json s = textureSlot(doc, baker, info, srgb, use);
        if (!s.is_null()) slots[key] = s;
    };
    if (pbr.contains("baseColorTexture")) put("baseColor", pbr["baseColorTexture"], true, TextureUse::Color);
    if (pbr.contains("metallicRoughnessTexture")) put("metalRough", pbr["metallicRoughnessTexture"], false, TextureUse::Data);
    if (m.contains("normalTexture")) put("normal", m["normalTexture"], false, TextureUse::Normal);
    if (m.contains("occlusionTexture")) put("occlusion", m["occlusionTexture"], false, TextureUse::Mask);
    if (m.contains("emissiveTexture")) put("emissive", m["emissiveTexture"], true, TextureUse::Color);
    for (const auto& binding : layerTextures) {
        if (const auto* info = binding.find(m)) {
            put(binding.slot, *info, binding.use == TextureUse::Color, binding.use);
            if (binding.use == TextureUse::Normal)
                out["coatNormalScale"] = info->value("scale", 1.0);
        }
    }
    out["textures"] = slots;

    // Unlit colors are output multipliers, not reflectance. Do not diagnose them as PBR mistakes.
    if (out["unlit"].get<bool>()) return out;
    // Validation: values that are probably authoring mistakes.
    const json bc = out["baseColor"];
    const double lum = 0.2126 * bc[0].get<double>() + 0.7152 * bc[1].get<double>() + 0.0722 * bc[2].get<double>();
    const bool hasBase = slots.contains("baseColor");
    if (!hasBase && lum < 0.012) doc.warn("base-color-dark", name, std::format("base color is almost black ({:.3f}); real materials rarely reflect less than 2%", lum));
    if (!hasBase && lum > 0.97) doc.warn("base-color-bright", name, std::format("base color is almost pure white ({:.3f}); real materials rarely reflect more than 95%", lum));
    const double metal = out["metallic"].get<double>();
    if (!slots.contains("metalRough") && metal > 0.15 && metal < 0.85) doc.warn("metalness-intermediate", name, std::format("metalness {:.2f} is neither 0 nor 1 and has no texture; physically a surface is metal or not", metal));
    if (!slots.contains("metalRough") && out["roughness"].get<double>() < 0.02) doc.warn("roughness-zero", name, "roughness is 0: a perfect mirror produces aliasing; use at least 0.02");
    const json em = out["emissive"];
    if (std::max({em[0].get<double>(), em[1].get<double>(), em[2].get<double>()}) * out["emissiveStrength"].get<double>() > 50.0)
        doc.warn("emissive-bright", name, "emissive strength is above 50; check the unit (nit)");
    return out;
}

// ---- meshes -------------------------------------------------------------------------------------------------------------------

struct Primitive {
    uint64_t vertexOffset = 0, indexOffset = 0;
    uint32_t vertexCount = 0, indexCount = 0;
    int material = -1;
    bool skinned = false;
    bool colored = false;
    uint64_t skinOffset = 0;
    uint32_t influenceCount = 0, requiredJoints = 0;
    uint32_t morphCount = 0;
    uint64_t morphOffset = 0;
    float bmin[3] = {1e30f, 1e30f, 1e30f}, bmax[3] = {-1e30f, -1e30f, -1e30f};
};

bool bakePrimitive(Document& doc, Blob& blob, const json& prim, float scale, Primitive& out, const std::string& where) {
    const int mode = prim.value("mode", 4);
    if (mode < 4 || mode > 6) {
        doc.warn("primitive-mode", where, std::format("primitive mode {} (points/lines) is skipped", mode));
        return false;
    }
    const json& attrs = prim["attributes"];
    if (!attrs.contains("POSITION")) return false;
    std::vector<float> pos, nrm, uv0, uv1, tan;
    size_t cp = 0, cn = 0, cu = 0, cu1 = 0, ct = 0;
    if (!readAccessorFloats(doc, attrs["POSITION"].get<int>(), pos, cp) || cp != 3) return false;
    const size_t n = pos.size() / 3;
    const bool hasNormal = attrs.contains("NORMAL") && readAccessorFloats(doc, attrs["NORMAL"].get<int>(), nrm, cn) && nrm.size() == n * 3;
    const bool hasUv0 = attrs.contains("TEXCOORD_0") && readAccessorFloats(doc, attrs["TEXCOORD_0"].get<int>(), uv0, cu) && uv0.size() == n * 2;
    const bool hasUv1 = attrs.contains("TEXCOORD_1") && readAccessorFloats(doc, attrs["TEXCOORD_1"].get<int>(), uv1, cu1) && uv1.size() == n * 2;
    const bool hasTan = attrs.contains("TANGENT") && readAccessorFloats(doc, attrs["TANGENT"].get<int>(), tan, ct) && tan.size() == n * 4;

    std::vector<uint32_t> indices;
    if (prim.contains("indices")) {
        if (!readIndices(doc, prim["indices"].get<int>(), indices)) return false;
    } else {
        indices.resize(n);
        for (size_t i = 0; i < n; ++i) indices[i] = static_cast<uint32_t>(i);
    }
    if (mode == 5) {   // triangle strip
        std::vector<uint32_t> tris;
        for (size_t i = 2; i < indices.size(); ++i) {
            if (i % 2 == 0) { tris.push_back(indices[i - 2]); tris.push_back(indices[i - 1]); tris.push_back(indices[i]); }
            else { tris.push_back(indices[i - 1]); tris.push_back(indices[i - 2]); tris.push_back(indices[i]); }
        }
        indices = std::move(tris);
    } else if (mode == 6) {  // triangle fan
        std::vector<uint32_t> tris;
        for (size_t i = 2; i < indices.size(); ++i) { tris.push_back(indices[0]); tris.push_back(indices[i - 1]); tris.push_back(indices[i]); }
        indices = std::move(tris);
    }
    indices.resize(indices.size() - indices.size() % 3);
    for (const auto i : indices)
        if (i >= n)
            throw std::runtime_error(std::format("{}: triangle index {} exceeds {} vertices", where, i, n));

    for (size_t i = 0; i < n; ++i) pos[i * 3] *= scale, pos[i * 3 + 1] *= scale, pos[i * 3 + 2] *= scale;

    // Normals when missing: area-weighted smooth normals.
    if (!hasNormal) {
        nrm.assign(n * 3, 0.0f);
        for (size_t t = 0; t + 2 < indices.size(); t += 3) {
            const uint32_t a = indices[t], b = indices[t + 1], c = indices[t + 2];
            const float e1[3] = {pos[c * 3] - pos[b * 3], pos[c * 3 + 1] - pos[b * 3 + 1], pos[c * 3 + 2] - pos[b * 3 + 2]};
            const float e2[3] = {pos[a * 3] - pos[b * 3], pos[a * 3 + 1] - pos[b * 3 + 1], pos[a * 3 + 2] - pos[b * 3 + 2]};
            const float cr[3] = {e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]};
            for (uint32_t v : {a, b, c}) { nrm[v * 3] += cr[0]; nrm[v * 3 + 1] += cr[1]; nrm[v * 3 + 2] += cr[2]; }
        }
        for (size_t i = 0; i < n; ++i) {
            const float l = std::sqrt(nrm[i * 3] * nrm[i * 3] + nrm[i * 3 + 1] * nrm[i * 3 + 1] + nrm[i * 3 + 2] * nrm[i * 3 + 2]);
            if (l > 0) { nrm[i * 3] /= l; nrm[i * 3 + 1] /= l; nrm[i * 3 + 2] /= l; }
        }
    }
    // Tangents when missing and UVs exist: per-vertex accumulation of the UV gradient.
    if (!hasTan && hasUv0) {
        std::vector<float> t3(n * 3, 0.0f), b3(n * 3, 0.0f);
        for (size_t t = 0; t + 2 < indices.size(); t += 3) {
            const uint32_t i0 = indices[t], i1 = indices[t + 1], i2 = indices[t + 2];
            const float x1 = pos[i1 * 3] - pos[i0 * 3], y1 = pos[i1 * 3 + 1] - pos[i0 * 3 + 1], z1 = pos[i1 * 3 + 2] - pos[i0 * 3 + 2];
            const float x2 = pos[i2 * 3] - pos[i0 * 3], y2 = pos[i2 * 3 + 1] - pos[i0 * 3 + 1], z2 = pos[i2 * 3 + 2] - pos[i0 * 3 + 2];
            const float s1 = uv0[i1 * 2] - uv0[i0 * 2], tt1 = uv0[i1 * 2 + 1] - uv0[i0 * 2 + 1];
            const float s2 = uv0[i2 * 2] - uv0[i0 * 2], tt2 = uv0[i2 * 2 + 1] - uv0[i0 * 2 + 1];
            const float det = s1 * tt2 - s2 * tt1;
            if (det == 0.0f) continue;
            const float r = 1.0f / det;
            const float tx = (tt2 * x1 - tt1 * x2) * r, ty = (tt2 * y1 - tt1 * y2) * r, tz = (tt2 * z1 - tt1 * z2) * r;
            const float bx = (s1 * x2 - s2 * x1) * r, by = (s1 * y2 - s2 * y1) * r, bz = (s1 * z2 - s2 * z1) * r;
            for (uint32_t v : {i0, i1, i2}) {
                t3[v * 3] += tx; t3[v * 3 + 1] += ty; t3[v * 3 + 2] += tz;
                b3[v * 3] += bx; b3[v * 3 + 1] += by; b3[v * 3 + 2] += bz;
            }
        }
        tan.assign(n * 4, 0.0f);
        for (size_t i = 0; i < n; ++i) {
            const float nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
            float tx = t3[i * 3], ty = t3[i * 3 + 1], tz = t3[i * 3 + 2];
            const float d = nx * tx + ny * ty + nz * tz;
            tx -= nx * d; ty -= ny * d; tz -= nz * d;
            float l = std::sqrt(tx * tx + ty * ty + tz * tz);
            if (l < 1e-12f) {
                const bool useX = std::abs(nx) < 0.9f;
                const float projection = useX ? nx : ny;
                tx = (useX ? 1.0f : 0.0f) - projection * nx;
                ty = (useX ? 0.0f : 1.0f) - projection * ny;
                tz = -projection * nz;
                l = std::sqrt(tx * tx + ty * ty + tz * tz);
            }
            if (l > 0) { tx /= l; ty /= l; tz /= l; }
            const float cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
            const float w = (cx * b3[i * 3] + cy * b3[i * 3 + 1] + cz * b3[i * 3 + 2]) < 0.0f ? -1.0f : 1.0f;
            tan[i * 4] = tx; tan[i * 4 + 1] = ty; tan[i * 4 + 2] = tz; tan[i * 4 + 3] = w;
        }
    }
    const bool haveTangents = tan.size() == n * 4;

    std::vector<float> verts(n * kVertexFloats, 0.0f);
    for (size_t i = 0; i < n; ++i) {
        float* v = verts.data() + i * kVertexFloats;
        v[0] = pos[i * 3]; v[1] = pos[i * 3 + 1]; v[2] = pos[i * 3 + 2];
        v[3] = nrm[i * 3]; v[4] = nrm[i * 3 + 1]; v[5] = nrm[i * 3 + 2];
        if (hasUv0) { v[6] = uv0[i * 2]; v[7] = uv0[i * 2 + 1]; }
        if (haveTangents) { v[8] = tan[i * 4]; v[9] = tan[i * 4 + 1]; v[10] = tan[i * 4 + 2]; v[11] = tan[i * 4 + 3]; }
        if (hasUv1) { v[12] = uv1[i * 2]; v[13] = uv1[i * 2 + 1]; }
        for (int c = 0; c < 3; ++c) {
            out.bmin[c] = std::min(out.bmin[c], v[c]);
            out.bmax[c] = std::max(out.bmax[c], v[c]);
        }
    }
    // Collect all influence sets before vertex fetch reordering. Pairs are compacted in final vertex order below.
    struct InfluenceSet {
        std::vector<float> joints, weights;
    };
    std::vector<InfluenceSet> sets;
    std::vector<uint32_t> sourceVertices;
    size_t attributes = 0;
    for (const auto& [name, value] : attrs.items()) {
        if (name.starts_with("JOINTS_") || name.starts_with("WEIGHTS_"))
            ++attributes;
    }
    if (attributes) {
        out.skinned = true;
        sets.reserve((attributes + 1) / 2);
        auto readSet = [&](const std::string& name, bool joints) {
            const auto invalid = [&] {
                return std::runtime_error(
                    std::format("{}: expected paired consecutive JOINTS_n/WEIGHTS_n, {} must be a VEC4 matching "
                                "POSITION (unsigned joints, float or normalized unsigned weights)",
                                where, name));
            };
            if (!attrs.contains(name) || !attrs[name].is_number_unsigned())
                throw invalid();
            const auto index = attrs[name].get<size_t>();
            const auto& accessors = doc.root.at("accessors");
            if (index >= accessors.size() || index > INT32_MAX)
                throw invalid();
            const auto& a = accessors.at(index);
            const auto type = a.value("componentType", 0);
            const bool integer = type == 5121 || type == 5123;
            const bool norm = a.value("normalized", false);
            if (a.value("type", std::string{}) != "VEC4" || a.value("count", size_t{}) != n ||
                (joints ? !integer || norm : !(integer && norm) && !(type == 5126 && !norm)))
                throw invalid();
            size_t channels = 0;
            std::vector<float> values;
            try {
                if (!readAccessorFloats(doc, static_cast<int>(index), values, channels))
                    throw invalid();
            } catch (const std::exception& e) {
                throw std::runtime_error(where + " " + name + ": " + e.what());
            }
            return values;
        };
        for (size_t set = 0; set * 2 < attributes; ++set) {
            auto& data = sets.emplace_back();
            data.joints = readSet("JOINTS_" + std::to_string(set), true);
            data.weights = readSet("WEIGHTS_" + std::to_string(set), false);
            for (size_t i = 0; i < data.weights.size(); ++i) {
                const float weight = data.weights[i];
                if (!std::isfinite(weight) || weight < 0 || weight > 1)
                    throw std::runtime_error(std::format("{}: WEIGHTS_{} vertex {} outside [0,1]", where, set, i / 4));
                if (weight > 0)
                    out.requiredJoints = std::max(out.requiredJoints, static_cast<uint32_t>(data.joints[i]) + 1);
            }
        }
    }
    if (attrs.contains("COLOR_0")) {
        const auto& id = attrs["COLOR_0"];
        const auto& accessors = doc.root["accessors"];
        const auto readColors = [&](std::vector<float>& colors, size_t& channels) {
            if (!id.is_number_integer() || id.get<int64_t>() < 0 || id.get<uint64_t>() >= accessors.size()) return false;
            const auto& a = accessors[id.get<size_t>()];
            if (!a.is_object() || !a.contains("componentType") || !a["componentType"].is_number_integer() ||
                !a.contains("type") || !a["type"].is_string() || !a.contains("count") || !a["count"].is_number_integer() ||
                (a.contains("normalized") && !a["normalized"].is_boolean())) return false;
            const auto type = a.value("type", std::string{});
            const auto& component = a["componentType"];
            const bool normalized = a.value("normalized", false);
            if ((type != "VEC3" && type != "VEC4") || a.value("count", size_t{}) != n ||
                !((component == 5126 && !normalized) || ((component == 5121 || component == 5123) && normalized)))
                return false;
            return readAccessorFloats(doc, id.get<int>(), colors, channels) &&
                   std::all_of(colors.begin(), colors.end(), [](float x) { return std::isfinite(x) && x >= 0 && x <= 1; });
        };
        std::vector<float> colors;
        size_t channels = 0;
        if (readColors(colors, channels)) {
            out.colored = true;
            for (size_t i = 0; i < n; ++i) {
                const float* c = colors.data() + i * channels;
                uint16_t packed[4] = {toHalf(c[0]), toHalf(c[1]), toHalf(c[2]), toHalf(channels == 4 ? c[3] : 1.0f)};
                if (!(packed[0] | packed[1] | packed[2] | packed[3])) packed[3] = 0x8000;  // -0, not the absent sentinel
                std::memcpy(verts.data() + i * kVertexFloats + 14, packed, sizeof(packed));
            }
        } else {
            doc.warn("vertex-color", where,
                     "invalid or unsupported COLOR_0; expected linear VEC3 or VEC4 in [0,1] (float or normalized "
                     "unsigned byte/short)");
        }
    }
    // Morph targets: per target and vertex a float4 position delta and a float4 normal delta (xyz, 0), scaled like the positions.
    std::vector<float> deltas;
    if (prim.contains("targets") && !prim["targets"].empty()) {
        const json& targets = prim["targets"];
        deltas.reserve(targets.size() * n * 8);
        for (const json& t : targets) {
            std::vector<float> dp, dn;
            size_t c1 = 0, c2 = 0;
            const bool hasP = t.contains("POSITION") && readAccessorFloats(doc, t["POSITION"].get<int>(), dp, c1) && dp.size() == n * 3;
            const bool hasN = t.contains("NORMAL") && readAccessorFloats(doc, t["NORMAL"].get<int>(), dn, c2) && dn.size() == n * 3;
            for (size_t i = 0; i < n; ++i) {
                for (int c = 0; c < 3; ++c) deltas.push_back(hasP ? dp[i * 3 + c] * scale : 0.0f);
                deltas.push_back(0.0f);
                for (int c = 0; c < 3; ++c) deltas.push_back(hasN ? dn[i * 3 + c] : 0.0f);
                deltas.push_back(0.0f);
            }
        }
        out.morphCount = static_cast<uint32_t>(targets.size());
    }
    out.material = prim.value("material", -1);

    // Index and vertex order optimisation (meshoptimizer): triangles are reordered for the vertex cache and for
    // overdraw, vertices for fetch locality. Every triangle keeps its vertices, so the picture is the same; vertices
    // only move, so the per-vertex streams that are not in `verts` (morph deltas and joint influences) use the same
    // remap. Alpha-blended materials are drawn in index order without sorting, so their triangle order is part of the
    // result and they are left alone. The overdraw pass uses bind-pose positions, so it is skipped for skinned and
    // morphed meshes (their cache order is still fine).
    size_t vertexCount = n;
    const bool blended = out.material >= 0 && static_cast<size_t>(out.material) < doc.root.value("materials", json::array()).size() &&
                         doc.root["materials"][static_cast<size_t>(out.material)].value("alphaMode", std::string("OPAQUE")) == "BLEND";
    if (!blended && indices.size() >= 3) {
        meshopt_optimizeVertexCache(indices.data(), indices.data(), indices.size(), n);
        if (!out.skinned && out.morphCount == 0) {
            meshopt_optimizeOverdraw(indices.data(), indices.data(), indices.size(), verts.data(), n, kVertexFloats * sizeof(float), 1.05f);
        }
        std::vector<unsigned int> remap(n);
        vertexCount = meshopt_optimizeVertexFetchRemap(remap.data(), indices.data(), indices.size(), n);
        meshopt_remapIndexBuffer(indices.data(), indices.data(), indices.size(), remap.data());
        std::vector<float> newVerts(vertexCount * kVertexFloats);
        meshopt_remapVertexBuffer(newVerts.data(), verts.data(), n, kVertexFloats * sizeof(float), remap.data());
        verts = std::move(newVerts);
        if (out.skinned) {
            sourceVertices.resize(vertexCount);
            for (size_t i = 0; i < n; ++i)
                if (remap[i] < vertexCount)
                    sourceVertices[remap[i]] = static_cast<uint32_t>(i);
        }
        if (out.morphCount > 0) {
            std::vector<float> newDeltas(static_cast<size_t>(out.morphCount) * vertexCount * 8);
            for (uint32_t t = 0; t < out.morphCount; ++t) {
                meshopt_remapVertexBuffer(newDeltas.data() + static_cast<size_t>(t) * vertexCount * 8, deltas.data() + static_cast<size_t>(t) * n * 8, n, 8 * sizeof(float), remap.data());
            }
            deltas = std::move(newDeltas);
        }
    }
    if (out.skinned) {
        // One directly uploadable buffer: vertex offsets, joint indices and normalized float32 weights.
        std::vector<uint32_t> offsets{0}, joints;
        std::vector<float> weights;
        offsets.reserve(vertexCount + 1);
        for (size_t i = 0; i < vertexCount; ++i) {
            const size_t vertex = sourceVertices.empty() ? i : sourceVertices[i];
            double sum = 0;
            for (const auto& set : sets) {
                for (size_t k = 4 * vertex; k < 4 * vertex + 4; ++k) {
                    if (set.weights[k] == 0)
                        continue;
                    joints.push_back(static_cast<uint32_t>(set.joints[k]));
                    weights.push_back(set.weights[k]);
                    sum += set.weights[k];
                }
            }
            if (sum == 0)
                throw std::runtime_error(std::format("{}: vertex {} has zero total skin weight", where, vertex));
            for (size_t k = offsets.back(); k < weights.size(); ++k) weights[k] = static_cast<float>(weights[k] / sum);
            if (vertexCount + 1 + 2 * joints.size() > UINT32_MAX / 4)
                throw std::runtime_error(where + ": skin exceeds 32-bit GPU byte addressing");
            offsets.push_back(static_cast<uint32_t>(joints.size()));
        }
        out.influenceCount = offsets.back();
        out.skinOffset = blob.append(offsets.data(), offsets.size() * sizeof(uint32_t));
        if (!joints.empty()) {
            blob.append(joints.data(), joints.size() * sizeof(uint32_t), 4);
            blob.append(weights.data(), weights.size() * sizeof(float), 4);
        }
    }
    if (out.morphCount > 0) out.morphOffset = blob.append(deltas.data(), deltas.size() * sizeof(float));
    out.vertexCount = static_cast<uint32_t>(vertexCount);
    out.indexCount = static_cast<uint32_t>(indices.size());
    out.vertexOffset = blob.append(verts.data(), verts.size() * sizeof(float));
    out.indexOffset = blob.append(indices.data(), indices.size() * sizeof(uint32_t));
    (void)where;
    return true;
}

}  // namespace

bool projectCompressTextures(const fs::path& projectDir) {
    std::vector<uint8_t> bytes;
    if (!readFileBytes(projectDir / "nova.json", bytes)) return true;
    try {
        const json root = json::parse(bytes.begin(), bytes.end());
        if (root.contains("assets") && root["assets"].is_object()) return root["assets"].value("compressTextures", true);
    } catch (const std::exception&) {
    }
    return true;
}

std::string hashSourceFiles(const fs::path& source, const CookOptions& options) {
    uint64_t h = 1469598103934665603ull;
    auto mix = [&](const uint8_t* p, size_t n) { for (size_t i = 0; i < n; ++i) { h ^= p[i]; h *= 1099511628211ull; } };
    std::vector<uint8_t> bytes;
    if (readFileBytes(source, bytes)) mix(bytes.data(), bytes.size());
    mix(reinterpret_cast<const uint8_t*>(&options.scale), sizeof(float));
    // Bump for incompatible cook layouts, including per-texture material layer bindings.
    const uint32_t formatVersion = 15;
    mix(reinterpret_cast<const uint8_t*>(&formatVersion), sizeof(formatVersion));
    const uint32_t textureKey = kTextureCookVersion * 2 + (options.compressTextures ? 1u : 0u);
    mix(reinterpret_cast<const uint8_t*>(&textureKey), sizeof(textureKey));
    // Do not trust timestamps: editing tools can preserve both file size and modification time.
    // Keep auxiliary memory bounded regardless of the number and size of external dependencies.
    if (!bytes.empty()) {
        try {
            const auto uris = externalUris(modelJson(bytes));
            if (!uris.empty()) {
                std::vector<uint8_t> chunk(64 * 1024);
                for (const auto& uri : uris) {
                    const uint64_t uriLength = uri.size();
                    mix(reinterpret_cast<const uint8_t*>(&uriLength), sizeof(uriLength));
                    mix(reinterpret_cast<const uint8_t*>(uri.data()), uri.size());
                    std::ifstream in(source.parent_path() / pathFromUtf8(percentDecode(uri)), std::ios::binary);
                    uint64_t length = 0;
                    while (in) {
                        in.read(reinterpret_cast<char*>(chunk.data()), static_cast<std::streamsize>(chunk.size()));
                        const auto count = static_cast<size_t>(in.gcount());
                        mix(chunk.data(), count);
                        length += count;
                    }
                    const uint8_t complete = in.eof() && !in.bad() ? 1 : 0;
                    mix(reinterpret_cast<const uint8_t*>(&length), sizeof(length));
                    mix(&complete, 1);
                }
            }
        } catch (const json::exception&) {
            // A malformed source is reported by cookGltf with its path and original parse error.
        }
    }
    return std::format("{:016x}", h);
}

Result<CookReport> cookGltf(const fs::path& source, const fs::path& output, const CookOptions& options) {
    std::vector<uint8_t> file;
    if (!readFileBytes(source, file)) return makeError(err::ASSET_1, "cannot read " + source.string());

    CookReport report;
    Document doc;
    doc.dir = source.parent_path();
    doc.findings = &report.findings;
    std::vector<uint8_t> glbBinary;
    try {
        doc.root = modelJson(file, &glbBinary);
    } catch (const std::exception& e) {
        return makeError(err::ASSET_1, std::format("{}: invalid glTF JSON: {}", source.string(), e.what()));
    }
    if (!doc.root.contains("asset") || !doc.root["asset"].value("version", std::string()).starts_with("2")) {
        return makeError(err::ASSET_1, source.string() + ": not a glTF 2.0 file (asset.version must be 2.x)");
    }
    if (auto r = loadBuffers(doc, glbBinary); !r) return r.error();

    try {
        Blob blob;
        TextureBaker baker{doc, blob, {}, {}, {}};
        baker.compress = options.compressTextures;
        baker.scanUsage();

        // Materials first so their textures are baked once.
        json materials = json::array();
        for (size_t i = 0; i < doc.root.value("materials", json::array()).size(); ++i) {
            materials.push_back(bakeMaterial(doc, baker, doc.root["materials"][i], i, options.scale));
        }
        // Declared extensions without a mapping that no material reported above (compression, variants, ...).
        for (const json& e : doc.root.value("extensionsUsed", json::array())) {
            if (e.is_string() && !kSupportedExtensions.contains(e.get<std::string>())) warnUnsupportedExtension(doc, e.get<std::string>(), "asset");
        }

        // Meshes.
        json meshes = json::array();
        float boundsMin[3] = {1e30f, 1e30f, 1e30f}, boundsMax[3] = {-1e30f, -1e30f, -1e30f};
        for (size_t mi = 0; mi < doc.root.value("meshes", json::array()).size(); ++mi) {
            const json& mesh = doc.root["meshes"][mi];
            const std::string meshName = mesh.value("name", "mesh " + std::to_string(mi));
            json prims = json::array();
            for (const json& prim : mesh.value("primitives", json::array())) {
                Primitive p;
                if (!bakePrimitive(doc, blob, prim, options.scale, p, meshName)) continue;
                prims.push_back({{"vertexCount", p.vertexCount}, {"indexCount", p.indexCount}, {"vertexOffset", p.vertexOffset},
                                 {"indexOffset", p.indexOffset}, {"material", p.material}, {"skinned", p.skinned},
                                 {"morphCount", p.morphCount}, {"morphOffset", p.morphOffset},
                                 {"min", {p.bmin[0], p.bmin[1], p.bmin[2]}}, {"max", {p.bmax[0], p.bmax[1], p.bmax[2]}}});
                if (p.colored) {
                    prims.back()["vertexColors"] = true;
                }
                if (p.skinned) {
                    prims.back()["skinOffset"] = p.skinOffset;
                    prims.back()["influenceCount"] = p.influenceCount;
                    prims.back()["requiredJoints"] = p.requiredJoints;
                }
                report.vertices += p.vertexCount;
                report.triangles += p.indexCount / 3;
                for (int c = 0; c < 3; ++c) { boundsMin[c] = std::min(boundsMin[c], p.bmin[c]); boundsMax[c] = std::max(boundsMax[c], p.bmax[c]); }
            }
            json meshJson = {{"name", meshName}, {"primitives", prims}};
            if (mesh.contains("weights")) meshJson["weights"] = mesh["weights"];
            if (mesh.contains("extras") && mesh["extras"].contains("targetNames")) meshJson["targetNames"] = mesh["extras"]["targetNames"];
            meshes.push_back(meshJson);
        }

        // Nodes (local transforms; the loader builds the hierarchy).
        json nodes = json::array();
        const json srcNodes = doc.root.value("nodes", json::array());
        std::vector<int> parent(srcNodes.size(), -1);
        for (size_t i = 0; i < srcNodes.size(); ++i) {
            for (const json& c : srcNodes[i].value("children", json::array())) {
                if (c.get<size_t>() < parent.size()) parent[c.get<size_t>()] = static_cast<int>(i);
            }
        }
        for (size_t i = 0; i < srcNodes.size(); ++i) {
            const json& n = srcNodes[i];
            json out = {{"name", n.value("name", "node " + std::to_string(i))}, {"parent", parent[i]}, {"mesh", n.value("mesh", -1)}};
            if (n.contains("matrix")) {
                json m = n["matrix"];
                m[12] = m[12].get<double>() * options.scale; m[13] = m[13].get<double>() * options.scale; m[14] = m[14].get<double>() * options.scale;
                out["matrix"] = m;
            }
            if (n.contains("translation")) {
                const json& t = n["translation"];
                out["translation"] = {t[0].get<double>() * options.scale, t[1].get<double>() * options.scale, t[2].get<double>() * options.scale};
            }
            if (n.contains("rotation")) out["rotation"] = n["rotation"];
            if (n.contains("scale")) out["scale"] = n["scale"];
            if (n.contains("skin")) {
                const auto& skin = doc.root.at("skins").at(n.at("skin").get<size_t>());
                const auto jointCount = skin.at("joints").size();
                for (const auto& p : meshes.at(n.at("mesh").get<size_t>()).at("primitives")) {
                    const auto required = p.value("requiredJoints", 0u);
                    if (!required || required > jointCount)
                        throw std::runtime_error(
                            std::format("node {}: skin has {} joints, mesh needs JOINTS_0/WEIGHTS_0 and {} joints", i,
                                        jointCount, required));
                }
                out["skin"] = n["skin"];
            }
            if (n.contains("extensions") && n["extensions"].contains("KHR_lights_punctual")) out["light"] = n["extensions"]["KHR_lights_punctual"].value("light", -1);
            nodes.push_back(out);
        }
        json scenes = json::array();
        for (const json& s : doc.root.value("scenes", json::array())) scenes.push_back({{"nodes", s.value("nodes", json::array())}});
        json lights = json::array();
        if (doc.root.contains("extensions") && doc.root["extensions"].contains("KHR_lights_punctual")) {
            lights = doc.root["extensions"]["KHR_lights_punctual"].value("lights", json::array());
        }

        // Skins: joint node indices and inverse bind matrices (column-major, translations scaled like the geometry).
        json skins = json::array();
        for (const json& sk : doc.root.value("skins", json::array())) {
            json joints = sk.value("joints", json::array());
            std::vector<float> ibm(joints.size() * 16, 0.0f);
            for (size_t j = 0; j < joints.size(); ++j) { ibm[j * 16] = ibm[j * 16 + 5] = ibm[j * 16 + 10] = ibm[j * 16 + 15] = 1.0f; }
            if (sk.contains("inverseBindMatrices")) {
                std::vector<float> m;
                size_t comps = 0;
                const auto index = sk.at("inverseBindMatrices").get<size_t>();
                const auto& a = doc.root.at("accessors").at(index);
                if (index > INT32_MAX || a.value("normalized", false) || a.value("componentType", 0) != 5126 ||
                    a.value("type", std::string{}) != "MAT4" || (!a.contains("bufferView") && !a.contains("sparse")) ||
                    !readAccessorFloats(doc, static_cast<int>(index), m, comps) || m.size() < ibm.size() ||
                    !std::all_of(m.begin(), m.end(), [](float x) { return std::isfinite(x); }))
                    throw std::runtime_error(
                        std::format("skin {}: inverseBindMatrices needs a finite float MAT4 per joint", skins.size()));
                std::copy_n(m.begin(), ibm.size(), ibm.begin());
                for (size_t j = 0; j < joints.size(); ++j)
                    for (size_t k = 12; k < 15; ++k) ibm[j * 16 + k] *= options.scale;
            }
            const uint64_t off = blob.append(ibm.data(), ibm.size() * sizeof(float));
            skins.push_back({{"name", sk.value("name", std::string())}, {"joints", joints}, {"inverseBindOffset", off}, {"skeleton", sk.value("skeleton", -1)}});
        }

        // Animations: per channel the key times and values (translations scaled; cubic splines resampled to linear at 30 Hz).
        json animations = json::array();
        for (const json& an : doc.root.value("animations", json::array())) {
            json channels = json::array();
            double duration = 0.0;
            for (const json& ch : an.value("channels", json::array())) {
                if (!ch.contains("target") || !ch["target"].contains("node")) continue;
                const int sampler = ch.value("sampler", -1);
                const json samplers = an.value("samplers", json::array());
                if (sampler < 0 || static_cast<size_t>(sampler) >= samplers.size()) continue;
                const json& sm = samplers[static_cast<size_t>(sampler)];
                const std::string path = ch["target"].value("path", std::string());
                if (path != "translation" && path != "rotation" && path != "scale" && path != "weights") continue;
                std::vector<float> times, values;
                size_t c1 = 0, c2 = 0;
                if (!readAccessorFloats(doc, sm["input"].get<int>(), times, c1) || !readAccessorFloats(doc, sm["output"].get<int>(), values, c2) || times.empty()) continue;
                const std::string interp = sm.value("interpolation", std::string("LINEAR"));
                size_t comps = path == "rotation" ? 4 : path == "weights" ? 0 : 3;
                const size_t perKey = interp == "CUBICSPLINE" ? 3 : 1;
                if (comps == 0) comps = values.size() / (times.size() * perKey);
                if (comps == 0 || values.size() < times.size() * perKey * comps) continue;
                if (interp == "CUBICSPLINE") {
                    // Resample: Hermite evaluation of (in-tangent, value, out-tangent) triplets at 30 Hz.
                    const double t0 = times.front(), t1 = times.back();
                    const size_t n = std::max<size_t>(2, static_cast<size_t>(std::ceil((t1 - t0) * 30.0)) + 1);
                    std::vector<float> rt(n), rv(n * comps);
                    for (size_t i = 0; i < n; ++i) {
                        const double t = std::min(t1, t0 + static_cast<double>(i) / 30.0);
                        rt[i] = static_cast<float>(t);
                        size_t k = 0;
                        while (k + 2 < times.size() && t > times[k + 1]) ++k;
                        const size_t k1 = std::min(k + 1, times.size() - 1);
                        const double dt = std::max(1e-9, static_cast<double>(times[k1]) - times[k]);
                        const double u = std::clamp((t - times[k]) / dt, 0.0, 1.0);
                        const double h00 = 2 * u * u * u - 3 * u * u + 1, h10 = u * u * u - 2 * u * u + u, h01 = -2 * u * u * u + 3 * u * u, h11 = u * u * u - u * u;
                        for (size_t c = 0; c < comps; ++c) {
                            const double p0 = values[(k * 3 + 1) * comps + c], m0 = values[(k * 3 + 2) * comps + c] * dt;
                            const double p1 = values[(k1 * 3 + 1) * comps + c], m1 = values[(k1 * 3) * comps + c] * dt;
                            rv[i * comps + c] = static_cast<float>(h00 * p0 + h10 * m0 + h01 * p1 + h11 * m1);
                        }
                    }
                    times = std::move(rt);
                    values = std::move(rv);
                } else {
                    values.resize(times.size() * comps);
                }
                if (path == "translation") for (float& v : values) v *= options.scale;
                const std::string mode = interp == "STEP" ? "step" : "linear";
                duration = std::max(duration, static_cast<double>(times.back()));
                const uint64_t tOff = blob.append(times.data(), times.size() * sizeof(float));
                const uint64_t vOff = blob.append(values.data(), values.size() * sizeof(float));
                channels.push_back({{"node", ch["target"]["node"]}, {"path", path}, {"interpolation", mode}, {"keys", times.size()}, {"components", comps},
                                    {"timesOffset", tOff}, {"valuesOffset", vOff}});
            }
            animations.push_back({{"name", an.value("name", std::string("animation"))}, {"duration", duration}, {"channels", channels}});
        }

        // Textures.
        json textures = json::array();
        for (const BakedTexture& t : baker.baked) {
            textures.push_back({{"name", t.name}, {"width", t.width}, {"height", t.height}, {"mips", t.mips}, {"srgb", t.srgb}, {"offset", t.offset},
                                {"size", t.size}, {"wrapS", t.wrapS}, {"wrapT", t.wrapT}, {"magFilter", t.magFilter}, {"minFilter", t.minFilter}, {"mipFilter", t.mipFilter}, {"format", t.format}});
        }

        // World-space bounds: transform every primitive box by its node's world matrix (column-major, double precision).
        {
            using Mat = std::array<double, 16>;
            auto mul = [](const Mat& a, const Mat& b) {
                Mat r{};
                for (int c = 0; c < 4; ++c)
                    for (int rr = 0; rr < 4; ++rr)
                        for (int k = 0; k < 4; ++k) r[c * 4 + rr] += a[k * 4 + rr] * b[c * 4 + k];
                return r;
            };
            auto local = [](const json& n) {
                Mat m{};
                if (n.contains("matrix")) {
                    for (int i = 0; i < 16; ++i) m[i] = n["matrix"][i].get<double>();
                    return m;
                }
                double qx = 0, qy = 0, qz = 0, qw = 1, sx = 1, sy = 1, sz = 1, tx = 0, ty = 0, tz = 0;
                if (n.contains("rotation")) { qx = n["rotation"][0]; qy = n["rotation"][1]; qz = n["rotation"][2]; qw = n["rotation"][3]; }
                if (n.contains("scale")) { sx = n["scale"][0]; sy = n["scale"][1]; sz = n["scale"][2]; }
                if (n.contains("translation")) { tx = n["translation"][0]; ty = n["translation"][1]; tz = n["translation"][2]; }
                m[0] = (1 - 2 * (qy * qy + qz * qz)) * sx; m[1] = 2 * (qx * qy + qz * qw) * sx; m[2] = 2 * (qx * qz - qy * qw) * sx;
                m[4] = 2 * (qx * qy - qz * qw) * sy; m[5] = (1 - 2 * (qx * qx + qz * qz)) * sy; m[6] = 2 * (qy * qz + qx * qw) * sy;
                m[8] = 2 * (qx * qz + qy * qw) * sz; m[9] = 2 * (qy * qz - qx * qw) * sz; m[10] = (1 - 2 * (qx * qx + qy * qy)) * sz;
                m[12] = tx; m[13] = ty; m[14] = tz; m[15] = 1;
                return m;
            };
            std::vector<Mat> world(nodes.size());
            std::vector<char> done(nodes.size(), 0);
            std::function<const Mat&(size_t)> resolve = [&](size_t i) -> const Mat& {
                if (done[i]) return world[i];
                Mat l = local(nodes[i]);
                const int par = nodes[i].value("parent", -1);
                world[i] = par >= 0 ? mul(resolve(static_cast<size_t>(par)), l) : l;
                done[i] = 1;
                return world[i];
            };
            float wmin[3] = {1e30f, 1e30f, 1e30f}, wmax[3] = {-1e30f, -1e30f, -1e30f};
            bool any = false;
            for (size_t i = 0; i < nodes.size(); ++i) {
                const int mi = nodes[i].value("mesh", -1);
                if (mi < 0 || static_cast<size_t>(mi) >= meshes.size()) continue;
                const Mat& w = resolve(i);
                for (const json& pr : meshes[static_cast<size_t>(mi)]["primitives"]) {
                    for (int corner = 0; corner < 8; ++corner) {
                        double v[3];
                        for (int c = 0; c < 3; ++c) v[c] = ((corner >> c) & 1) ? pr["max"][c].get<double>() : pr["min"][c].get<double>();
                        for (int c = 0; c < 3; ++c) {
                            const float x = static_cast<float>(w[0 + c] * v[0] + w[4 + c] * v[1] + w[8 + c] * v[2] + w[12 + c]);
                            wmin[c] = std::min(wmin[c], x); wmax[c] = std::max(wmax[c], x);
                        }
                        any = true;
                    }
                }
            }
            if (any) { std::copy(wmin, wmin + 3, boundsMin); std::copy(wmax, wmax + 3, boundsMax); }
        }

        // Scene-level validation: scale and size.
        std::copy(boundsMin, boundsMin + 3, report.boundsMin);
        std::copy(boundsMax, boundsMax + 3, report.boundsMax);
        if (report.vertices > 0) {
            const float ex = boundsMax[0] - boundsMin[0], ey = boundsMax[1] - boundsMin[1], ez = boundsMax[2] - boundsMin[2];
            const float largest = std::max({ex, ey, ez});
            if (largest > 2000.0f) report.findings.push_back({"warning", "scale-large", "scene", std::format("the model is {:.0f} m across; it is probably exported in centimeters or millimeters (use a scale override of 0.01 or 0.001)", largest)});
            if (largest < 0.01f) report.findings.push_back({"warning", "scale-small", "scene", std::format("the model is {:.4f} m across; it is probably exported in kilometers or has a wrong scale", largest)});
            if (ez > 0 && ey / std::max({ex, ez}) > 8.0f) report.findings.push_back({"warning", "axis", "scene", "the model is far taller than wide; check that Y is up (glTF is Y-up)"});
        }
        if (report.triangles > 20000000)
            report.findings.push_back(
                {"warning", "triangles", "scene", std::format("{} triangles; consider simplifying", report.triangles)});

        report.meshes = static_cast<uint32_t>(meshes.size());
        report.materials = static_cast<uint32_t>(materials.size());
        report.textures = static_cast<uint32_t>(textures.size());
        report.bytes = blob.data.size();

        json findings = json::array();
        for (const CookFinding& f : report.findings) findings.push_back({{"severity", f.severity}, {"code", f.code}, {"where", f.where}, {"message", f.message}});
        json header = {{"version", 2},
                       {"source", source.filename().string()},
                       {"generator", "nova cook"},
                       {"scale", options.scale},
                       {"meshes", meshes},
                       {"materials", materials},
                       {"textures", textures},
                       {"nodes", nodes},
                       {"scenes", scenes},
                       {"skins", skins},
                       {"animations", animations},
                       {"scene", doc.root.value("scene", 0)},
                       {"lights", lights},
                       {"report",
                        {{"blobBytes", report.bytes},
                         {"vertices", report.vertices},
                         {"triangles", report.triangles},
                         {"findings", findings},
                         {"min", {boundsMin[0], boundsMin[1], boundsMin[2]}},
                         {"max", {boundsMax[0], boundsMax[1], boundsMax[2]}}}}};
        const auto dependencies = externalUris(doc.root);
        if (!dependencies.empty()) header["externalUris"] = dependencies;
        std::string text = header.dump();
        while ((text.size() + 12) % 16) text.push_back(' ');
        const uint32_t jsonBytes = static_cast<uint32_t>(text.size());
        const uint32_t blobOffset = 12 + jsonBytes;

        std::error_code ec;
        fs::create_directories(output.parent_path(), ec);
        const fs::path temp = output.string() + ".tmp";
        {
            std::ofstream out(temp, std::ios::binary);
            if (!out) return makeError(err::IO_1, "cannot write " + temp.string());
            out.write("NBK1", 4);
            out.write(reinterpret_cast<const char*>(&jsonBytes), 4);
            out.write(reinterpret_cast<const char*>(&blobOffset), 4);
            out.write(text.data(), static_cast<std::streamsize>(text.size()));
            out.write(reinterpret_cast<const char*>(blob.data.data()), static_cast<std::streamsize>(blob.data.size()));
            if (!out) return makeError(err::IO_1, "write failed for " + temp.string());
        }
        fs::rename(temp, output, ec);
        if (ec) {
            fs::remove(output, ec);
            fs::rename(temp, output, ec);
            if (ec) return makeError(err::IO_1, "cannot move the baked file into place: " + ec.message());
        }
    } catch (const std::exception& e) {
        return makeError(err::ASSET_1, std::format("{}: {}", source.string(), e.what()));
    }
    return report;
}

namespace {
// Only read metadata here. A length mismatch detects a truncated upload without scanning the payload on a hit.
std::optional<CookReport> cachedReport(const fs::path& path) {
    std::ifstream in(path, std::ios::binary | std::ios::ate);
    if (!in) return {};
    const std::streamoff size = in.tellg();
    if (size < 12) return {};
    in.seekg(0);
    char magic[4];
    uint32_t length = 0, offset = 0;
    if (!in.read(magic, 4) || std::memcmp(magic, "NBK1", 4) || !in.read(reinterpret_cast<char*>(&length), 4) ||
        !in.read(reinterpret_cast<char*>(&offset), 4) || 12ull + length != offset || offset % 16 || offset > size) return {};
    try {
        std::string text(length, '\0');
        if (!in.read(text.data(), length)) return {};
        const json header = json::parse(text);
        if (header.at("version") != 2)
            return {};
        const auto& data = header.at("report");
        CookReport r;
        r.bytes = static_cast<uint64_t>(size - offset);
        if (!data.at("blobBytes").is_number_unsigned() || data.at("blobBytes") != r.bytes || !data.at("vertices").is_number_unsigned() ||
            !data.at("triangles").is_number_unsigned() || !data.at("findings").is_array()) return {};
        r.vertices = data.at("vertices").get<uint64_t>();
        r.triangles = data.at("triangles").get<uint64_t>();
        auto count = [&](const char* key) { return static_cast<uint32_t>(header.at(key).get_ref<const json::array_t&>().size()); };
        r.meshes = count("meshes");
        r.materials = count("materials");
        r.textures = count("textures");
        for (int i = 0; i < 3; ++i) {
            r.boundsMin[i] = data.at("min").at(i).get<float>();
            r.boundsMax[i] = data.at("max").at(i).get<float>();
        }
        for (const auto& f : data.at("findings")) {
            r.findings.push_back({f.at("severity").get<std::string>(), f.at("code").get<std::string>(),
                                  f.at("where").get<std::string>(), f.at("message").get<std::string>()});
        }
        return r;
    } catch (const json::exception&) {
        return {};
    }
}
}  // namespace

Result<CachedGltf> cookGltfCached(const fs::path& source, const fs::path& cacheDir, const CookOptions& options) {
    const fs::path path = cacheDir / (source.stem().string() + "-" + hashSourceFiles(source, options) + ".nbake");
    if (auto report = cachedReport(path)) return CachedGltf{path, std::move(*report), true};
    auto result = cookGltf(source, path, options);
    if (!result) return result.error();
    return CachedGltf{path, result.takeValue(), false};
}

}  // namespace nova::asset
