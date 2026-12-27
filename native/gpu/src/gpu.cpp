#include "nova/gpu/gpu.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <format>
#include <nlohmann/json.hpp>
#include <regex>
#include <set>
#include <string_view>
#include <thread>

#include "nova/core/log.h"
#include "nova/core/pak.h"
#include "shader_cache.h"

namespace nova::gpu {
namespace fs = std::filesystem;

Result<void> validateParamBytes(size_t bytes, std::string_view operation) {
    if (bytes <= kMaxParamBytes)
        return {};
    return makeError(err::GPU_7, std::format("{}: parameter block is {} bytes, limit {} bytes ({} bytes over). {}",
                                             operation, bytes, kMaxParamBytes, bytes - kMaxParamBytes, kParamAdvice));
}

Result<void> validateParamLayout(const CompiledProgram& program, const fs::path& file) {
    // Check the final DXIL-adjusted layout on every path, including caches and hot reload, before installing it.
    const auto layout = nlohmann::json::parse(program.layoutJson, nullptr, false);
    if (!layout.contains("size") || !layout["size"].is_number_unsigned())
        return makeError(err::GPU_7, file.generic_string() + ": missing or invalid reflected b0 size");
    const auto bytes = layout["size"].get<size_t>();
    if (bytes > kMaxParamBytes) {
        std::string context = file.generic_string();
        for (const auto& entry : program.entryPoints) context += " " + entry.name;
        context += " b0";
        if (layout.contains("name") && layout["name"].is_string())
            context += " " + layout["name"].get<std::string>();
        if (layout.contains("fields") && layout["fields"].is_array()) {
            for (const auto& field : layout["fields"]) {
                if (!field.contains("offset") || !field["offset"].is_number_unsigned() || !field.contains("size") ||
                    !field["size"].is_number_unsigned() || !field.contains("name") || !field["name"].is_string())
                    continue;
                const auto offset = field["offset"].get<size_t>();
                const auto size = field["size"].get<size_t>();
                if (offset > kMaxParamBytes || size > kMaxParamBytes - offset) {
                    context += std::format(" (field '{}' at byte {}, {} bytes)", field["name"].get<std::string>(),
                                           offset, size);
                    break;
                }
            }
        }
        return validateParamBytes(bytes, context);
    }
    return {};
}

namespace {

// bindgen reads these same tables for the public and raw script contracts.
enum class FormatRole { Color, Depth, Compressed };
struct FormatEntry {
    std::string_view name;
    nvrhi::Format value;
    FormatRole role;
};
constexpr FormatEntry kFormats[] = {
    {"r8unorm", nvrhi::Format::R8_UNORM, FormatRole::Color},
    {"rg8unorm", nvrhi::Format::RG8_UNORM, FormatRole::Color},
    {"rgba8unorm", nvrhi::Format::RGBA8_UNORM, FormatRole::Color},
    {"rgba8srgb", nvrhi::Format::SRGBA8_UNORM, FormatRole::Color},
    {"bgra8unorm", nvrhi::Format::BGRA8_UNORM, FormatRole::Color},
    {"r16float", nvrhi::Format::R16_FLOAT, FormatRole::Color},
    {"rg16float", nvrhi::Format::RG16_FLOAT, FormatRole::Color},
    {"rgba16float", nvrhi::Format::RGBA16_FLOAT, FormatRole::Color},
    {"r32float", nvrhi::Format::R32_FLOAT, FormatRole::Color},
    {"rg32float", nvrhi::Format::RG32_FLOAT, FormatRole::Color},
    {"rgba32float", nvrhi::Format::RGBA32_FLOAT, FormatRole::Color},
    {"r32uint", nvrhi::Format::R32_UINT, FormatRole::Color},
    {"rg32uint", nvrhi::Format::RG32_UINT, FormatRole::Color},
    {"rgba32uint", nvrhi::Format::RGBA32_UINT, FormatRole::Color},
    {"r32sint", nvrhi::Format::R32_SINT, FormatRole::Color},
    {"r16uint", nvrhi::Format::R16_UINT, FormatRole::Color},
    {"rgb10a2unorm", nvrhi::Format::R10G10B10A2_UNORM, FormatRole::Color},
    {"rg11b10float", nvrhi::Format::R11G11B10_FLOAT, FormatRole::Color},
    {"depth32float", nvrhi::Format::D32, FormatRole::Depth},
    {"depth24stencil8", nvrhi::Format::D24S8, FormatRole::Depth},
    {"depth16", nvrhi::Format::D16, FormatRole::Depth},
    {"bc1unorm", nvrhi::Format::BC1_UNORM, FormatRole::Compressed},
    {"bc1srgb", nvrhi::Format::BC1_UNORM_SRGB, FormatRole::Compressed},
    {"bc3unorm", nvrhi::Format::BC3_UNORM, FormatRole::Compressed},
    {"bc3srgb", nvrhi::Format::BC3_UNORM_SRGB, FormatRole::Compressed},
    {"bc4unorm", nvrhi::Format::BC4_UNORM, FormatRole::Compressed},
    {"bc5unorm", nvrhi::Format::BC5_UNORM, FormatRole::Compressed},
    {"bc7unorm", nvrhi::Format::BC7_UNORM, FormatRole::Compressed},
    {"bc7srgb", nvrhi::Format::BC7_UNORM_SRGB, FormatRole::Compressed},
};

template <class T>
struct Option {
    std::string_view name;
    T value;
};
constexpr Option<nvrhi::ComparisonFunc> kDepthCompare[] = {
    {"less", nvrhi::ComparisonFunc::Less},       {"lessequal", nvrhi::ComparisonFunc::LessOrEqual},
    {"greater", nvrhi::ComparisonFunc::Greater}, {"greaterequal", nvrhi::ComparisonFunc::GreaterOrEqual},
    {"always", nvrhi::ComparisonFunc::Always},
};
constexpr Option<nvrhi::RasterCullMode> kCull[] = {
    {"none", nvrhi::RasterCullMode::None},
    {"back", nvrhi::RasterCullMode::Back},
    {"front", nvrhi::RasterCullMode::Front},
};
enum class Blend { None, Alpha, Additive };
constexpr Option<Blend> kBlend[] = {
    {"none", Blend::None},
    {"alpha", Blend::Alpha},
    {"additive", Blend::Additive},
};
constexpr Option<bool> kFilter[] = {
    {"nearest", false},
    {"linear", true},
};
constexpr Option<nvrhi::SamplerAddressMode> kAddress[] = {
    {"clamp", nvrhi::SamplerAddressMode::Clamp},
    {"repeat", nvrhi::SamplerAddressMode::Wrap},
    {"mirror", nvrhi::SamplerAddressMode::Mirror},
    {"border", nvrhi::SamplerAddressMode::Border},
};

template <class Entry, size_t N, class Accept>
auto option(const Entry (&table)[N], std::string_view field, std::string_view name, Accept accept)
    -> Result<decltype(Entry::value)> {
    for (const auto& entry : table)
        if (entry.name == name && accept(entry))
            return entry.value;
    std::string choices;
    for (const auto& entry : table) {
        if (!accept(entry))
            continue;
        if (!choices.empty())
            choices += ", ";
        choices += entry.name;
    }
    return makeError(err::GPU_7, std::format("{} '{}' is invalid. Choose {}", field, name, choices));
}

template <class Entry, size_t N>
auto option(const Entry (&table)[N], std::string_view field, std::string_view name) {
    return option(table, field, name, [](const auto&) { return true; });
}

Result<nvrhi::Format> attachmentFormat(std::string_view field, std::string_view name, FormatRole role) {
    return option(kFormats, field, name, [role](const FormatEntry& entry) { return entry.role == role; });
}

}  // namespace

nvrhi::Format parseFormat(const std::string& name) {
    auto parsed = option(kFormats, "TextureDesc.format", name);
    return parsed ? parsed.value() : nvrhi::Format::UNKNOWN;
}

namespace {

constexpr uint32_t kResourceCapacity = 32768;
constexpr uint32_t kSamplerCapacity = 512;

struct BufferRes {
    nvrhi::BufferHandle buffer;
    uint64_t size = 0;
    uint32_t usage = 0;
    uint32_t stride = 0;
    uint32_t srv = kInvalidIndex;
    uint32_t uav = kInvalidIndex;
    std::string name;
};

// A texture owns the last recorded write of each mip, even when the game keeps it
// unchanged for hours. Weak edges freeze the input version without keeping a chain
// of old frames (or GPU resources) alive. Missing versions are never rebound.
struct TextureWrite;
struct TextureInput {
    Id id;
    uint32_t mip;
    std::weak_ptr<const TextureWrite> version;
    bool known;
    enum class Role { Direct, Depth, Blend } role = Role::Direct;
};
struct TextureWrite {
    uint64_t frame;
    size_t command;
    const char* operation;
    Id pipeline = 0;
    std::shared_ptr<const Gpu::Presentation::Program> program;
    std::string entry;
    std::vector<TextureInput> inputs;
    std::array<uint32_t, 4> region{};
    bool truncated = false;
};

struct TextureRes {
    nvrhi::TextureHandle texture;
    TextureDesc desc;
    nvrhi::Format format = nvrhi::Format::UNKNOWN;
    uint32_t srv = kInvalidIndex;
    uint32_t uav = kInvalidIndex;
    uint32_t srgb = kInvalidIndex;
    using NativeState = std::unordered_map<std::string, std::shared_ptr<void>>;
    std::unique_ptr<NativeState> nativeState;
    std::vector<std::shared_ptr<const TextureWrite>> lastWrite;
};

struct AccelRes {
    nvrhi::rt::AccelStructHandle as;
    bool top = false;
    uint32_t srv = kInvalidIndex;
    nvrhi::rt::GeometryDesc geometry;  // BLAS: keeps the vertex and index buffers alive until the structure is destroyed
    std::string name;
};

struct SamplerRes {
    nvrhi::SamplerHandle sampler;
    uint32_t index = kInvalidIndex;
};

struct PipelineRes {
    bool isGraphics = false;
    bool isMesh = false;
    ComputePipelineDesc compute;
    GraphicsPipelineDesc graphics;
    std::vector<fs::path> deps;
    std::shared_ptr<const Gpu::Presentation::Program> program;
    nvrhi::ComputePipelineHandle computePipeline;
    nvrhi::GraphicsPipelineHandle graphicsPipeline;
    nvrhi::MeshletPipelineHandle meshletPipeline;
    nvrhi::FramebufferInfo framebufferInfo;
    std::string layoutJson;
    uint32_t threadGroup[3] = {1, 1, 1};
    uint32_t version = 1;  // bumped by every successful shader hot reload
    const char* origin = "compiled";  // "compiled", "cache", "engine-cache" or "prebuilt"
};

struct Slot {
    std::variant<std::monostate, BufferRes, TextureRes, SamplerRes, PipelineRes, AccelRes> value;
    uint32_t generation = 1;
    uint32_t created = 0;  // script generation
    bool persistent = false;
    bool alive = false;
};

struct Retired {
    uint64_t frame = 0;
    uint64_t id = 0;                // the object's id: commands recorded before it was disposed still name it
    std::variant<std::unique_ptr<BufferRes>, std::unique_ptr<TextureRes>, std::unique_ptr<SamplerRes>,
                 std::unique_ptr<PipelineRes>, std::unique_ptr<AccelRes>> keep;
    std::vector<uint32_t> resourceSlots;
    std::vector<uint32_t> samplerSlots;
};

// Keep paired staging resources out of the project's ticket queue. Compare only valid texels, never row padding.
struct NativeProbe {
    Gpu::NativeSample sample;
    nvrhi::StagingTextureHandle before, after;
    size_t rowBytes;
    uint32_t height;

    static bool snapshot(nvrhi::ICommandList* cmd, nvrhi::ITexture* source, nvrhi::IStagingTexture* target,
                         nvrhi::TextureSlice from = {}) {
        const nvrhi::TextureSubresourceSet selected(from.mipLevel, 1, from.arraySlice, 1);
        const auto previous = cmd->getTextureSubresourceState(source, from.arraySlice, from.mipLevel);
        if (previous == nvrhi::ResourceStates::Unknown)
            return false;
        cmd->setTextureState(source, selected, nvrhi::ResourceStates::CopySource);
        cmd->commitBarriers();
        cmd->copyTexture(target, nvrhi::TextureSlice(), source, from);
        cmd->setTextureState(source, selected, previous);
        cmd->commitBarriers();
        return true;
    }

    void complete(nvrhi::IDevice* device) {
        if (sample.state == "pending") {
            size_t aPitch = 0, bPitch = 0;
            auto map = [&](nvrhi::IStagingTexture* t, size_t& pitch) {
                return static_cast<const uint8_t*>(
                    device->mapStagingTexture(t, {}, nvrhi::CpuAccessMode::Read, &pitch));
            };
            const auto* a = map(before, aPitch);
            const auto* b = map(after, bPitch);
            sample.state = "readback_failed";
            if (a && b && aPitch >= rowBytes && bPitch >= rowBytes) {
                sample.state = "unchanged";
                for (size_t y = 0; y < height; ++y) {
                    if (std::memcmp(a + y * aPitch, b + y * bPitch, rowBytes) != 0) {
                        sample.state = "changed";
                        break;
                    }
                }
            }
            if (a)
                device->unmapStagingTexture(before);
            if (b)
                device->unmapStagingTexture(after);
        }
        before = nullptr;
        after = nullptr;
    }
};

// One selected packet command only. The write ledger verifies the target *after* recording,
// including skipped commands. Never assume an untouched texture has a defined before value.
struct PixelProbe {
    Gpu::PixelSample sample;
    nvrhi::StagingTextureHandle before, after;
    nvrhi::TextureSlice from;
    size_t bytes = 0;

    void begin(const PixelRequest& p, TextureRes* t, nvrhi::IDevice* device, nvrhi::ICommandList* cmd) {
        sample.state = "texture_not_found";
        if (!t)
            return;
        auto td = t->texture->getDesc();
        const auto& fi = nvrhi::getFormatInfo(td.format);
        sample.name = t->desc.name;
        sample.format = fi.name;
        sample.state = "unsupported_texture";
        if (td.dimension != nvrhi::TextureDimension::Texture2D || td.arraySize != 1 || td.sampleCount != 1 ||
            fi.blockSize != 1 || !fi.bytesPerBlock || fi.hasDepth || fi.hasStencil)
            return;
        sample.state = "mip_out_of_range";
        if (p.mip >= td.mipLevels)
            return;
        sample.width = std::max(1u, td.width >> p.mip);
        sample.height = std::max(1u, td.height >> p.mip);
        sample.state = "xy_out_of_range";
        if (p.x >= sample.width || p.y >= sample.height)
            return;
        from.setOrigin(p.x, p.y).setSize(1, 1, 1).setMipLevel(p.mip);
        bytes = fi.bytesPerBlock;
        td.width = td.height = td.mipLevels = 1;
        td.isRenderTarget = td.isUAV = td.isTypeless = false;
        td.initialState = nvrhi::ResourceStates::CopyDest;
        td.keepInitialState = true;
        sample.state = "readback_failed";
        after = device->createStagingTexture(td, nvrhi::CpuAccessMode::Read);
        if (!after)
            return;
        if (t->lastWrite[p.mip]) {
            before = device->createStagingTexture(td, nvrhi::CpuAccessMode::Read);
            if (!before || !NativeProbe::snapshot(cmd, t->texture, before, from))
                return;
        }
        sample.state = "armed";
    }

    void end(const PixelRequest& p, TextureRes* t, nvrhi::ICommandList* cmd) {
        if (sample.state != "armed")
            return;
        sample.state = "no_matching_write";
        if (!t)
            return;
        const auto& write = t->lastWrite[p.mip];
        if (!write || write->frame != p.frame || write->command != p.command)
            return;
        sample.operation = write->operation;
        sample.entry = write->entry;
        if (sample.operation.starts_with("native-") && sample.operation != "native-output")
            return;
        if (write->program) {
            sample.shader = write->program->shader;
            sample.version = write->program->version;
            sample.entry = write->program->entry;
        }
        sample.state = NativeProbe::snapshot(cmd, t->texture, after, from) ? "pending" : "readback_failed";
    }

    void complete(nvrhi::IDevice* device) {
        if (sample.state == "pending") {
            auto read = [&](nvrhi::IStagingTexture* staging, std::vector<uint8_t>& value) {
                size_t pitch = 0;
                const auto* data = static_cast<const uint8_t*>(
                    device->mapStagingTexture(staging, {}, nvrhi::CpuAccessMode::Read, &pitch));
                if (!data)
                    return false;
                if (pitch >= bytes)
                    value.assign(data, data + bytes);
                device->unmapStagingTexture(staging);
                return pitch >= bytes;
            };
            if (!read(after, sample.after) || (before && !read(before, sample.before)))
                sample.state = "readback_failed";
            else if (!before)
                sample.state = "no_prior_write";
            else
                sample.state = sample.before == sample.after ? "unchanged" : "changed";
        }
        before = after = nullptr;
    }
};

// Access under Impl::mutex. Only unmapped buffers past their submission fence can enter this cache.
struct ReadbackCache {
    uint64_t maxBytes = 32ull << 20;
    static constexpr uint64_t idleFrames = 60;
    static constexpr size_t maxBuffers = 16;
    struct Entry {
        nvrhi::BufferHandle buffer;
        uint64_t frame;
    };
    std::deque<Entry> idle;
    uint64_t bytes = 0, allocations = 0, reuses = 0, deliveredBytes = 0, directBytes = 0;

    void discardOldest() {
        bytes -= idle.front().buffer->getDesc().byteSize;
        idle.pop_front();
    }
    void expire(uint64_t frame) {
        while (!idle.empty() && frame >= idle.front().frame + idleFrames) discardOldest();
    }
    void recycle(nvrhi::BufferHandle buffer, uint64_t frame) {
        const auto size = buffer->getDesc().byteSize;
        if (size > maxBytes)
            return;
        while (bytes > maxBytes - size || idle.size() >= maxBuffers) discardOldest();
        idle.push_back({std::move(buffer), frame});
        bytes += size;
    }
    nvrhi::BufferHandle take(uint64_t size) {
        for (auto it = idle.begin(); it != idle.end(); ++it) {
            if (it->buffer->getDesc().byteSize != size)
                continue;
            auto buffer = std::move(it->buffer);
            idle.erase(it);
            bytes -= size;
            ++reuses;
            return buffer;
        }
        return {};
    }
};

struct PendingReadback {
    uint64_t ticket = 0;
    uint64_t frame = 0;
    nvrhi::BufferHandle buffer;
    nvrhi::StagingTextureHandle texture;
    ReadbackAllocator allocate;
    size_t rowBytes = 0;
    uint32_t rows = 1, width = 0, height = 0;
    std::string format;
};

Id makeId(uint32_t slot, uint32_t generation) { return (static_cast<uint64_t>(generation) << 32) | (slot + 1); }

nvrhi::ResourceStates initialStateFor(uint32_t usage, bool texture) {
    if (texture) {
        if (usage & TextureUsage::Streaming) return nvrhi::ResourceStates::Common;
        if (usage & TextureUsage::Sampled) return nvrhi::ResourceStates::ShaderResource;
        if (usage & TextureUsage::Storage) return nvrhi::ResourceStates::UnorderedAccess;
        if (usage & TextureUsage::RenderTarget) return nvrhi::ResourceStates::RenderTarget;
        if (usage & TextureUsage::DepthStencil) return nvrhi::ResourceStates::DepthWrite;
        return nvrhi::ResourceStates::CopyDest;
    }
    if (usage & BufferUsage::Streaming) return nvrhi::ResourceStates::Common;
    if (usage & BufferUsage::Storage) return nvrhi::ResourceStates::ShaderResource;
    if (usage & BufferUsage::Vertex) return nvrhi::ResourceStates::VertexBuffer;
    if (usage & BufferUsage::Index) return nvrhi::ResourceStates::IndexBuffer;
    return nvrhi::ResourceStates::CopyDest;
}

// Pulls "--> file:line:col" out of Slang's diagnostic text for the log's src field.
std::string diagnosticSource(const std::string& text) {
    static const std::regex re(R"(-->\s*(.+?):(\d+):(\d+))");
    std::smatch m;
    if (std::regex_search(text, m, re)) return m[1].str() + ":" + m[2].str() + ":" + m[3].str();
    return {};
}

std::string normalizeKey(const fs::path& p) {
    std::string s = p.lexically_normal().generic_string();
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return s;
}

int64_t unixMillis() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
}

std::string joinStrings(const std::vector<std::string>& v, char sep) {
    std::string out;
    for (size_t i = 0; i < v.size(); ++i) out += (i ? std::string(1, sep) : std::string()) + v[i];
    return out;
}

std::vector<std::string> splitString(const std::string& s, char sep) {
    std::vector<std::string> out;
    size_t start = 0;
    while (true) {
        size_t at = s.find(sep, start);
        out.push_back(s.substr(start, at == std::string::npos ? std::string::npos : at - start));
        if (at == std::string::npos) break;
        start = at + 1;
    }
    return out;
}

bool validDefines(const std::vector<std::string>& defines) {
    return std::all_of(defines.begin(), defines.end(), [](const auto& def) {
        return !def.empty() && def.find_first_of("\t\r\n\x1f") == std::string::npos &&
               def.find('\0') == std::string::npos;
    });
}

// One line of the pipeline manifest per pipeline description (tab separated).
std::string descLine(const ComputePipelineDesc& c) {
    return "C\t" + c.file + "\t" + c.entry + "\t" + c.name + "\t" + joinStrings(c.defines, '\x1f');
}

std::string descLine(const GraphicsPipelineDesc& g) {
    return "G\t" + g.file + "\t" + g.vertexEntry + "\t" + g.meshEntry + "\t" + g.amplificationEntry + "\t" + g.pixelEntry + "\t" + joinStrings(g.colorFormats, ',') + "\t" +
           g.depthFormat + "\t" + g.cull + "\t" + g.blend + "\t" + (g.depthTest ? "1" : "0") + "\t" + (g.depthWrite ? "1" : "0") + "\t" + g.depthCompare + "\t" +
           (g.instanceInput ? "1" : "0") + "\t" + g.name + (g.defines.empty() ? "" : "\t" + joinStrings(g.defines, '\x1f'));
}

bool parseDescLine(const std::string& line, ComputePipelineDesc& c, GraphicsPipelineDesc& g, bool& isGraphics) {
    const std::vector<std::string> f = splitString(line, '\t');
    if (f.size() == 5 && f[0] == "C") {
        isGraphics = false;
        c.file = f[1];
        c.entry = f[2];
        c.name = f[3];
        c.defines = f[4].empty() ? std::vector<std::string>{} : splitString(f[4], '\x1f');
        return true;
    }
    if ((f.size() == 15 || f.size() == 16) && f[0] == "G") {
        isGraphics = true;
        g.file = f[1];
        g.vertexEntry = f[2];
        g.meshEntry = f[3];
        g.amplificationEntry = f[4];
        g.pixelEntry = f[5];
        g.colorFormats = f[6].empty() ? std::vector<std::string>{} : splitString(f[6], ',');
        g.depthFormat = f[7];
        g.cull = f[8];
        g.blend = f[9];
        g.depthTest = f[10] == "1";
        g.depthWrite = f[11] == "1";
        g.depthCompare = f[12];
        g.instanceInput = f[13] == "1";
        g.name = f[14];
        g.defines = f.size() == 16 && !f[15].empty() ? splitString(f[15], '\x1f') : std::vector<std::string>{};
        return true;
    }
    return false;
}

}  // namespace

struct Gpu::Impl {
    GpuDesc desc;
    nvrhi::IDevice* device = nullptr;
    std::unique_ptr<ShaderCompiler> compiler;
    std::unique_ptr<ShaderCache> shaderCache, engineCache;
    mutable std::mutex mutex;
    // Serializes the NVRHI calls that create shaders and pipelines (the game thread and the warm-up thread both make them).
    std::mutex createMutex;
    // Pipelines built ahead by the warm-up thread (packaged games), by manifest line; each is handed out once.
    std::mutex prebuiltMutex;
    std::unordered_map<std::string, PipelineRes> prebuilt;
    std::set<std::string> createdLines;
    // Lines being built right now: by the warm-up thread (one at a time) and by the game thread (a request that found nothing prebuilt). The game thread waits
    // for the warm-up thread's line instead of building it a second time; the warm-up thread skips the lines the game thread builds and, before it reports
    // that it is finished, waits for those to be logged, so that a pipeline the game asked for while the warm-up was still running is never logged after it.
    std::condition_variable_any prebuiltCv;
    std::string warmBuilding;
    std::set<std::string> gameBuilding;
    std::thread warmThread;
    std::atomic<bool> stopWarm{false};

    nvrhi::BindingLayoutHandle pushLayout;
    nvrhi::BindingSetHandle pushSet;
    nvrhi::BindingLayoutHandle resourceLayout;
    nvrhi::BindingLayoutHandle samplerLayout;
    nvrhi::DescriptorTableHandle resourceTable;
    nvrhi::DescriptorTableHandle samplerTable;
    uint32_t resourceBase = 0;
    uint32_t samplerBase = 0;
    std::vector<uint32_t> freeResourceSlots, freeSamplerSlots;
    uint32_t nextResourceSlot = 0, nextSamplerSlot = 0;

    std::map<std::string, NativeHandler> natives;
    std::map<std::string, ServiceHandler> services;
    std::vector<Slot> slots;
    std::vector<uint32_t> freeSlots;
    std::deque<Retired> retired;
    std::vector<Command> recording;
    uint64_t currentFrame = 0;
    std::atomic<uint64_t> commandErrors{0};
    Presentation presentation;
    // Retain recently superseded versions for cross-frame dependencies, bounded even for TAA feedback.
    std::array<std::shared_ptr<const TextureWrite>, Presentation::retainedWrites> recentWrites{};
    size_t nextWrite = 0;
    uint64_t nextTicket = 1;
    std::vector<PendingReadback> pendingReadbacks;
    ReadbackCache readbackCache;
    PixelProbe pixel;
    std::vector<NativeProbe> probes;
    size_t completedProbes = 0;
    uint64_t probeBytes = 0;

    void completeProbes(uint64_t frame) {
        if (desc.pixel.frame && desc.pixel.frame <= frame && pixel.after)
            pixel.complete(device);
        while (completedProbes < probes.size() && probes[completedProbes].sample.frame <= frame)
            probes[completedProbes++].complete(device);
    }
    std::vector<ReadbackResult> completedReadbacks;

    // Per-pass GPU timing: three frame slots of timer queries, filled by execute and read by frameCompleted.
    struct PassTimer {
        std::string name;
        std::string timingKey;
        nvrhi::TimerQueryHandle query;
    };
    std::vector<PassTimer> passTimers[rhi::kTimerSlots];
    size_t passTimersUsed[rhi::kTimerSlots]{};
    bool passTimersIncomplete[rhi::kTimerSlots]{};
    bool latestPassTimingsComplete = false;
    uint64_t passTimerFrame[rhi::kTimerSlots]{};
    size_t passTimerSlot = 0;                // slot of the frame being recorded
    size_t activePass = SIZE_MAX;            // index in passTimers[passTimerSlot] of the pass being timed
    std::vector<PassTiming> latestTimings;
    std::map<uint64_t, std::vector<PassTiming>> timingHistory;  // by frame, the last 16
    std::map<uint64_t, double> frameTimes;                       // by frame, the last 16

    // Built-in present blit.
    nvrhi::GraphicsPipelineHandle blitPipeline;
    nvrhi::GraphicsPipelineHandle blitPipelineHdr;
    nvrhi::GraphicsPipelineHandle blitPipelineHdr10;   // R10G10B10A2 target (hdr=pq)
    nvrhi::FramebufferHandle blitFramebufferHdr;
    nvrhi::ITexture* blitFramebufferHdrTarget = nullptr;
    nvrhi::SamplerHandle blitSampler;
    uint32_t blitSamplerIndex = kInvalidIndex;
    nvrhi::FramebufferHandle blitFramebuffer;
    nvrhi::ITexture* blitFramebufferTarget = nullptr;
    // Command IDs include the slot generation. The render thread evicts attachment sets at fence completion.
    using Attachments = std::pair<std::vector<Id>, Id>;
    std::map<Attachments, nvrhi::FramebufferHandle> framebuffers;
    std::atomic<size_t> cachedFramebuffers{0};

    // ---- slot helpers (mutex held) -------------------------------------------------------------------------
    Result<uint32_t> allocResourceSlot() {
        if (!freeResourceSlots.empty()) {
            uint32_t s = freeResourceSlots.back();
            freeResourceSlots.pop_back();
            return s;
        }
        if (nextResourceSlot >= kResourceCapacity) return makeError(err::GPU_7, "descriptor table is full (32768 resources alive)");
        return nextResourceSlot++;
    }
    Result<uint32_t> allocSamplerSlot() {
        if (!freeSamplerSlots.empty()) {
            uint32_t s = freeSamplerSlots.back();
            freeSamplerSlots.pop_back();
            return s;
        }
        if (nextSamplerSlot >= kSamplerCapacity) return makeError(err::GPU_7, "sampler table is full (512 samplers alive)");
        return nextSamplerSlot++;
    }

    Id allocate(Slot value, uint32_t scriptGeneration) {
        uint32_t index;
        if (!freeSlots.empty()) {
            index = freeSlots.back();
            freeSlots.pop_back();
        } else {
            index = static_cast<uint32_t>(slots.size());
            slots.emplace_back();
        }
        Slot& s = slots[index];
        uint32_t gen = s.generation;
        s = std::move(value);
        s.generation = gen;
        s.alive = true;
        s.created = scriptGeneration;
        return makeId(index, gen);
    }

    Slot* find(Id id) {
        uint32_t index = static_cast<uint32_t>(id & 0xffffffffu);
        uint32_t gen = static_cast<uint32_t>(id >> 32);
        if (index == 0 || index > slots.size()) return nullptr;
        Slot& s = slots[index - 1];
        return (s.alive && s.generation == gen) ? &s : nullptr;
    }

    template <class T>
    T* findAs(Id id) {
        Slot* s = find(id);
        return s ? std::get_if<T>(&s->value) : nullptr;
    }

    /// Only for replay of already recorded commands, under the lock. New API calls must use live slots.
    /// Match the full generation-tagged id, not a potentially reused slot. Hot-reload keepalives have no id.
    template <class T>
    T* recorded(Id id) {
        // A live buffer can never be a retired texture of the same generation.
        if (Slot* slot = find(id))
            return std::get_if<T>(&slot->value);
        if (!id) return nullptr;
        for (Retired& r : retired) {
            if (r.id != id) continue;
            auto* value = std::get_if<std::unique_ptr<T>>(&r.keep);
            return value ? value->get() : nullptr;
        }
        return nullptr;
    }

    void destroyLocked(Id id) {
        Slot* s = find(id);
        if (!s) return;
        Retired r;
        // Commands already recorded for the frame being built (frame currentFrame + 1) may still carry this resource's descriptor
        // indices, so its slots are only reused once that frame has completed.
        r.frame = currentFrame + 1;
        r.id = id;
        if (auto* b = std::get_if<BufferRes>(&s->value)) {
            if (b->srv != kInvalidIndex) r.resourceSlots.push_back(b->srv);
            if (b->uav != kInvalidIndex) r.resourceSlots.push_back(b->uav);
            r.keep = std::make_unique<BufferRes>(std::move(*b));
        } else if (auto* t = std::get_if<TextureRes>(&s->value)) {
            if (t->srv != kInvalidIndex) r.resourceSlots.push_back(t->srv);
            if (t->uav != kInvalidIndex) r.resourceSlots.push_back(t->uav);
            if (t->srgb != kInvalidIndex)
                r.resourceSlots.push_back(t->srgb);
            r.keep = std::make_unique<TextureRes>(std::move(*t));
        } else if (auto* a = std::get_if<AccelRes>(&s->value)) {
            if (a->srv != kInvalidIndex) r.resourceSlots.push_back(a->srv);
            r.keep = std::make_unique<AccelRes>(std::move(*a));
        } else if (auto* sm = std::get_if<SamplerRes>(&s->value)) {
            if (sm->index != kInvalidIndex) r.samplerSlots.push_back(sm->index);
            r.keep = std::make_unique<SamplerRes>(std::move(*sm));
        } else if (auto* p = std::get_if<PipelineRes>(&s->value)) {
            r.keep = std::make_unique<PipelineRes>(std::move(*p));
        }
        retired.push_back(std::move(r));
        s->value = std::monostate{};
        s->alive = false;
        s->persistent = false;
        s->generation = (s->generation + 1) & 0x1fffff;
        if (s->generation == 0) s->generation = 1;
        freeSlots.push_back(static_cast<uint32_t>((id & 0xffffffffu) - 1));
    }

    // ---- shader compilation -------------------------------------------------------------------------------------
    fs::path resolveShader(const std::string& file) const {
        fs::path p(file);
        if (p.is_absolute()) return p.lexically_normal();
        fs::path inProject = (desc.shaderDir / p).lexically_normal();
        if (fs::exists(inProject)) return inProject;
        fs::path inEngine = (desc.engineShaderDir / p).lexically_normal();
        if (fs::exists(inEngine)) return inEngine;
        return inProject;
    }

    nvrhi::ShaderHandle makeShader(const CompiledEntryPoint& entry, nvrhi::ShaderType type) {
        nvrhi::ShaderDesc sd;
        sd.shaderType = type;
        sd.entryName = entry.name.c_str();
        sd.debugName = entry.name.c_str();
        return device->createShader(sd, entry.dxil.data(), entry.dxil.size());
    }

    nvrhi::BindingLayoutVector bindingLayouts() const {
        nvrhi::BindingLayoutVector v;
        v.push_back(pushLayout);
        v.push_back(resourceLayout);
        v.push_back(samplerLayout);
        return v;
    }

    nvrhi::BlendState blendState(Blend mode, size_t targets) const {
        nvrhi::BlendState bs;
        for (size_t i = 0; i < targets && i < nvrhi::c_MaxRenderTargets; ++i) {
            auto& rt = bs.targets[i];
            if (mode == Blend::Alpha) {
                rt.enableBlend().setSrcBlend(nvrhi::BlendFactor::SrcAlpha).setDestBlend(nvrhi::BlendFactor::InvSrcAlpha)
                    .setSrcBlendAlpha(nvrhi::BlendFactor::One).setDestBlendAlpha(nvrhi::BlendFactor::InvSrcAlpha);
            } else if (mode == Blend::Additive) {
                rt.enableBlend().setSrcBlend(nvrhi::BlendFactor::One).setDestBlend(nvrhi::BlendFactor::One)
                    .setSrcBlendAlpha(nvrhi::BlendFactor::One).setDestBlendAlpha(nvrhi::BlendFactor::One);
            }
        }
        return bs;
    }

    bool engineSource(const fs::path& file) const {
        if (desc.engineShaderDir.empty())
            return false;
        std::error_code ec;
        const auto relative = fs::relative(file, desc.engineShaderDir, ec);
        return !ec && !relative.empty() && *relative.begin() != "..";
    }

    // An imported engine module can acquire a higher-priority project source after compilation.
    // The compiler only records files it actually opened, so normal dependency hashes miss additions.
    fs::path projectImport(const fs::path& dependency) const {
        if (desc.shaderDir.empty() || desc.engineShaderDir.empty())
            return {};
        const auto relative = dependency.lexically_relative(desc.engineShaderDir);
        if (relative.empty() || *relative.begin() == "..")
            return {};
        return desc.shaderDir / relative;
    }

    bool importsCurrent(const CompiledProgram& program) const {
        for (const auto& dep : program.dependencies) {
            if (dep == program.dependencies.front())
                continue;  // Entry path checked by ShaderCache::load.
            const auto candidate = projectImport(dep);
            if (candidate.empty())
                continue;
            std::error_code ec;
            if (fs::exists(candidate, ec) || ec)
                return false;
        }
        return true;
    }

    // Compare only programs with identical entry points. A nearby set of switches is evidence, never a substitute.
    Error missingShader(const PipelineRes& request) const {
        const auto& c = request.compute;
        const auto& g = request.graphics;
        const bool graphics = request.isGraphics;
        const auto file = portableShaderId(graphics ? g.file : c.file);
        const auto& defines = graphics ? g.defines : c.defines;
        nlohmann::json detail = {{"kind", "missing_shader"},
                                 {"file", file},
                                 {"pipeline", graphics ? g.name : c.name},
                                 {"type", graphics ? "graphics" : "compute"},
                                 {"defines", defines}};
        if (graphics) {
            detail["entries"] = {{"vertex", g.vertexEntry},
                                 {"mesh", g.meshEntry},
                                 {"amplification", g.amplificationEntry},
                                 {"pixel", g.pixelEntry}};
        } else {
            detail["entries"] = {{"compute", c.entry}};
        }
        size_t best = SIZE_MAX;
        std::string difference;
        for (const auto& line : shaderCache->manifest()) {
            ComputePipelineDesc other;
            GraphicsPipelineDesc draw;
            bool isDraw = false;
            if (!parseDescLine(line, other, draw, isDraw) || isDraw != graphics ||
                portableShaderId(isDraw ? draw.file : other.file) != file)
                continue;
            if (isDraw ? (draw.vertexEntry != g.vertexEntry || draw.pixelEntry != g.pixelEntry ||
                          draw.meshEntry != g.meshEntry || draw.amplificationEntry != g.amplificationEntry)
                       : other.entry != c.entry)
                continue;
            const auto& flags = isDraw ? draw.defines : other.defines;
            std::vector<std::string> added, removed;
            for (const auto& flag : defines)
                if (std::ranges::find(flags, flag) == flags.end())
                    added.push_back(flag);
            for (const auto& flag : flags)
                if (std::ranges::find(defines, flag) == defines.end())
                    removed.push_back(flag);
            const size_t distance = added.size() + removed.size();
            if (distance >= best && flags != defines)
                continue;
            best = distance;
            detail["nearest"] = {{"added", added}, {"removed", removed}, {"same_ordered_defines", flags == defines}};
            difference.clear();
            for (const auto& name : added)
                if (difference.size() < 240)
                    difference += " +" + name.substr(0, name.find('='));
            for (const auto& name : removed)
                if (difference.size() < 240)
                    difference += " -" + name.substr(0, name.find('='));
            if (flags == defines)
                break;
        }
        const std::string message = file + " is not in the packaged shader cache" +
                                    (difference.empty() ? "" : " (vs closest recording:" + difference + ")") +
                                    ". Record this state with nova package --frames, package.record or --verify-replay";
        log::write(log::Level::Error, "shader", &err::GPU_7, message, err::GPU_7.hint, file,
                   detail.dump(-1, ' ', false, nlohmann::json::error_handler_t::replace));
        return makeError(err::GPU_7, message);
    }

    // Compiles and creates the NVRHI objects of a pipeline description into `out`. No locks needed.
    Result<void> buildPipeline(PipelineRes& out) {
        fs::path file = resolveShader(out.isGraphics ? out.graphics.file : out.compute.file);
        std::vector<EntryPointRequest> requests;
        nvrhi::RenderState rs;
        if (!out.isGraphics) {
            requests.push_back({out.compute.entry, ShaderStage::Compute});
        } else {
            const GraphicsPipelineDesc& g = out.graphics;
            if (g.vertexEntry.empty() == g.meshEntry.empty()) {
                return makeError(err::GPU_7, "graphics pipeline needs exactly one of vertexEntry or meshEntry");
            }
            if (g.colorFormats.size() > nvrhi::c_MaxRenderTargets)
                return makeError(err::GPU_7, std::format("GraphicsPipelineDesc.colorFormats has {} targets, limit {}",
                                                         g.colorFormats.size(), nvrhi::c_MaxRenderTargets));
            nvrhi::FramebufferInfo fbInfo;
            for (size_t i = 0; i < g.colorFormats.size(); ++i) {
                auto fmt = attachmentFormat(std::format("GraphicsPipelineDesc.colorFormats[{}]", i), g.colorFormats[i],
                                            FormatRole::Color);
                if (!fmt)
                    return fmt.error();
                fbInfo.colorFormats.push_back(fmt.value());
            }
            if (!g.depthFormat.empty()) {
                auto fmt = attachmentFormat("GraphicsPipelineDesc.depthFormat", g.depthFormat, FormatRole::Depth);
                if (!fmt)
                    return fmt.error();
                fbInfo.depthFormat = fmt.value();
            }
            fbInfo.sampleCount = 1;
            out.framebufferInfo = fbInfo;
            auto cull = option(kCull, "GraphicsPipelineDesc.cull", g.cull);
            auto blend = option(kBlend, "GraphicsPipelineDesc.blend", g.blend);
            auto compare = option(kDepthCompare, "GraphicsPipelineDesc.depthCompare", g.depthCompare);
            if (!cull)
                return cull.error();
            if (!blend)
                return blend.error();
            if (!compare)
                return compare.error();
            rs.rasterState.frontCounterClockwise = true;
            rs.rasterState.cullMode = cull.value();
            rs.blendState = blendState(blend.value(), g.colorFormats.size());
            rs.depthStencilState.depthTestEnable = g.depthTest;
            rs.depthStencilState.depthWriteEnable = g.depthWrite;
            rs.depthStencilState.depthFunc = compare.value();
            if (!g.vertexEntry.empty()) requests.push_back({g.vertexEntry, ShaderStage::Vertex});
            if (!g.meshEntry.empty()) requests.push_back({g.meshEntry, ShaderStage::Mesh});
            if (!g.amplificationEntry.empty()) requests.push_back({g.amplificationEntry, ShaderStage::Amplitude});
            if (!g.pixelEntry.empty()) requests.push_back({g.pixelEntry, ShaderStage::Pixel});
        }
        const auto& defines = out.isGraphics ? out.graphics.defines : out.compute.defines;
        std::string cacheKey = portableShaderId(out.isGraphics ? out.graphics.file : out.compute.file) + "|";
        for (const EntryPointRequest& rq : requests) cacheKey += rq.name + ":" + std::to_string(static_cast<int>(rq.stage)) + ",";
        cacheKey += "|";
        if (!defines.empty()) {
            // Length prefixes keep a comma inside a macro value distinct from two macros.
            cacheKey += out.isGraphics ? "G:" : "C:";
            for (const auto& define : defines) cacheKey += std::to_string(define.size()) + ":" + define;
        }
        Result<CompiledProgram> compiled = makeError(err::GPU_7, "no shader compiler");
        out.origin = "compiled";
        if (shaderCache) {
            if (auto hit =
                    shaderCache->load(cacheKey, file, [&](const auto& program) { return importsCurrent(program); });
                hit) {
                compiled = std::move(*hit);
                out.origin = "cache";
            }
        }
        // Never share project entry points, dependencies, macro values or pipeline names. Keep the local cache
        // self-contained for package recording. The archive reader never consults either writable directory.
        const bool share =
            !compiled && engineCache && engineSource(file) &&
            std::all_of(defines.begin(), defines.end(), [](const auto& flag) {
                return flag.starts_with("NOVA_") &&
                       flag.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_") == std::string::npos;
            });
        auto engineOnly = [&](const CompiledProgram& program) {
            return !program.dependencies.empty() &&
                   std::all_of(program.dependencies.begin(), program.dependencies.end(),
                               [&](const auto& path) { return engineSource(path); });
        };
        const auto started = fs::file_time_type::clock::now();
        if (share) {
            if (auto hit = engineCache->load(
                    cacheKey, file,
                    [&](const auto& program) { return importsCurrent(program) && engineOnly(program); });
                hit) {
                shaderCache->store(cacheKey, *hit, started);
                compiled = std::move(*hit);
                out.origin = "engine-cache";
            }
        }
        if (!compiled) {
            if (!compiler)
                return missingShader(out);
            log::info("shader", "cache miss: compiling {}", file.filename().string());
            compiled = compiler->compile(file, requests, defines);
            if (compiled && shaderCache) {
                shaderCache->store(cacheKey, compiled.value(), started);
                if (share && engineOnly(compiled.value()))
                    engineCache->store(cacheKey, compiled.value(), started);
            }
        }
        if (!compiled) return compiled.error();
        CompiledProgram& program = compiled.value();
        if (auto valid = validateParamLayout(program, file); !valid)
            return valid;
        if (!program.diagnostics.empty()) {
            log::write(log::Level::Warn, "shader", &err::SHADER_1, "Slang warnings in " + file.generic_string() + ":\n" + program.diagnostics,
                       "Warnings do not stop the shader from working; fix them to keep the log clean.", diagnosticSource(program.diagnostics));
        }
        out.deps = program.dependencies;
        // Freeze the exact installed program, including import overrides, before publishing it.
        const auto source = [&](const fs::path& path) {
            for (const auto& root : {desc.shaderDir, desc.engineShaderDir}) {
                if (root.empty())
                    continue;
                const auto relative = path.lexically_relative(root);
                if (!relative.empty() && *relative.begin() != "..")
                    return (root == desc.shaderDir ? "shaders/" : "engine:shaders/") + relative.generic_string();
            }
            return path.generic_string();
        };
        auto provenance = std::make_shared<Gpu::Presentation::Program>();
        provenance->shader = out.isGraphics ? out.graphics.file : out.compute.file;
        provenance->entry = out.isGraphics ? out.graphics.pixelEntry : out.compute.entry;
        provenance->version = out.version;
        provenance->defines = defines;
        if (out.isGraphics) {
            provenance->depthTest = out.graphics.depthTest;
            provenance->depthWrite = out.graphics.depthTest && out.graphics.depthWrite;
            provenance->blend = rs.blendState.targets[0].blendEnable;
        }
        if (!desc.packagedShaders) {
            for (const auto& dep : out.deps) {
                auto path = source(dep);
                if (std::ranges::find(provenance->sources, path) == provenance->sources.end())
                    provenance->sources.push_back(std::move(path));
            }
        }
        out.program = std::move(provenance);
        out.layoutJson = program.layoutJson;
        for (int i = 0; i < 3; ++i) out.threadGroup[i] = program.entryPoints[0].threadGroupSize[i];
        std::lock_guard createLock(createMutex);

        if (!out.isGraphics) {
            nvrhi::ComputePipelineDesc pd;
            pd.CS = makeShader(program.entryPoints[0], nvrhi::ShaderType::Compute);
            pd.bindingLayouts = bindingLayouts();
            out.computePipeline = device->createComputePipeline(pd);
            if (!out.computePipeline) return makeError(err::GPU_7, "NVRHI rejected the compute pipeline for " + file.generic_string());
            return {};
        }

        const GraphicsPipelineDesc& g = out.graphics;
        auto& fbInfo = out.framebufferInfo;
        nvrhi::ShaderHandle ps;
        for (const CompiledEntryPoint& e : program.entryPoints) {
            if (e.stage == ShaderStage::Pixel) ps = makeShader(e, nvrhi::ShaderType::Pixel);
        }
        if (g.meshEntry.empty()) {
            nvrhi::GraphicsPipelineDesc pd;
            for (const CompiledEntryPoint& e : program.entryPoints) {
                if (e.stage == ShaderStage::Vertex) pd.VS = makeShader(e, nvrhi::ShaderType::Vertex);
            }
            if (g.instanceInput && pd.VS) {
                nvrhi::VertexAttributeDesc attr;
                attr.name = "INSTANCE";
                attr.format = nvrhi::Format::R32_UINT;
                attr.arraySize = 1;
                attr.bufferIndex = 0;
                attr.offset = 0;
                attr.elementStride = 4;
                attr.isInstanced = true;
                pd.inputLayout = device->createInputLayout(&attr, 1);
            }
            pd.PS = ps;
            pd.primType = nvrhi::PrimitiveType::TriangleList;
            pd.renderState = rs;
            pd.bindingLayouts = bindingLayouts();
            out.graphicsPipeline = device->createGraphicsPipeline(pd, fbInfo);
            if (!out.graphicsPipeline) return makeError(err::GPU_7, "NVRHI rejected the graphics pipeline for " + file.generic_string());
        } else {
            nvrhi::MeshletPipelineDesc pd;
            for (const CompiledEntryPoint& e : program.entryPoints) {
                if (e.stage == ShaderStage::Mesh) pd.MS = makeShader(e, nvrhi::ShaderType::Mesh);
                if (e.stage == ShaderStage::Amplitude) pd.AS = makeShader(e, nvrhi::ShaderType::Amplification);
            }
            pd.PS = ps;
            pd.primType = nvrhi::PrimitiveType::TriangleList;
            pd.renderState = rs;
            pd.bindingLayouts = bindingLayouts();
            out.meshletPipeline = device->createMeshletPipeline(pd, fbInfo);
            out.isMesh = true;
            if (!out.meshletPipeline) return makeError(err::GPU_7, "NVRHI rejected the mesh pipeline for " + file.generic_string());
        }
        return {};
    }

    // The shader file as the cache key names it: relative to the project's shaders/ or the engine's shaders, so a package made on one machine finds its entries on another.
    std::string portableShaderId(const std::string& file) const {
        fs::path p(file);
        if (!p.is_absolute()) return p.generic_string();
        std::error_code ec;
        for (auto [root, prefix] : {std::pair{desc.engineShaderDir, std::string("engine:")}, std::pair{desc.shaderDir, std::string()}}) {
            if (root.empty()) continue;
            fs::path rel = fs::relative(p, root, ec);
            if (!ec && !rel.empty() && *rel.begin() != "..") return prefix + rel.generic_string();
        }
        return p.generic_string();
    }

    // ---- pipeline cache and warm-up ----------------------------------------------------------------------
    // Hands out the pipeline the warm-up thread built (waiting for it when it is building exactly this one right now).
    // When there is none, the caller builds it and must call endGameBuild(line) once it has logged it (see GameBuild).
    bool takePrebuilt(const std::string& line, PipelineRes& out) {
        std::unique_lock lock(prebuiltMutex);
        for (;;) {
            auto it = prebuilt.find(line);
            if (it != prebuilt.end()) {
                out = std::move(it->second);
                out.origin = "prebuilt";
                prebuilt.erase(it);
                return true;
            }
            if (warmBuilding != line) break;
            prebuiltCv.wait(lock);
        }
        gameBuilding.insert(line);
        return false;
    }

    void endGameBuild(const std::string& line) {
        {
            std::lock_guard lock(prebuiltMutex);
            gameBuilding.erase(line);
        }
        prebuiltCv.notify_all();
    }

    // Marks a line the game thread builds itself until it has been logged (scope guard around takePrebuilt + build + noteCreated).
    struct GameBuild {
        Impl& d;
        const std::string& line;
        bool pending = false;
        ~GameBuild() {
            if (pending) d.endGameBuild(line);
        }
    };

    void noteCreated(const std::string& line, const std::string& name, const char* origin, double ms) {
        {
            std::lock_guard lock(prebuiltMutex);
            createdLines.insert(line);
        }
        if (shaderCache) shaderCache->record(line);
        log::info("shader", "pipeline {} ready in {:.2f} ms ({})", name, ms, origin);
    }

    void warmUp() {
        const auto t0 = std::chrono::steady_clock::now();
        const std::vector<std::string> lines = shaderCache->manifest();
        const std::set<std::string> listed(lines.begin(), lines.end());
        size_t built = 0, failed = 0;
        for (const std::string& line : lines) {
            if (stopWarm.load()) return;
            {
                std::lock_guard lock(prebuiltMutex);
                if (createdLines.contains(line) || prebuilt.contains(line) || gameBuilding.contains(line)) continue;
                warmBuilding = line;
            }
            PipelineRes res;
            const bool ok = parseDescLine(line, res.compute, res.graphics, res.isGraphics) && buildPipeline(res);
            if (!ok)
                ++failed;
            {
                std::lock_guard lock(prebuiltMutex);
                warmBuilding.clear();
                if (ok && !createdLines.contains(line)) {
                    prebuilt[line] = std::move(res);
                    ++built;
                }
            }
            prebuiltCv.notify_all();
        }
        {
            // A listed pipeline the game thread is building right now was asked for during the warm-up: let it be logged before the warm-up is reported finished.
            std::unique_lock lock(prebuiltMutex);
            prebuiltCv.wait(lock, [&] {
                return stopWarm.load() || std::none_of(gameBuilding.begin(), gameBuilding.end(), [&](const std::string& l) { return listed.contains(l); });
            });
        }
        if (failed)
            log::error(err::GPU_7, "shader", "shader warm-up failed for {} of {} listed pipelines", failed,
                       lines.size());
        log::info("shader", "shader warm-up finished: {} of {} pipelines built in {:.0f} ms", built, lines.size(),
                  std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count());
    }

    nvrhi::IFramebuffer* framebufferFor(const CmdDraw& draw, const std::vector<nvrhi::ITexture*>& colors,
                                        nvrhi::ITexture* depth) {
        Attachments key{draw.colorTargets, draw.depthTarget};
        auto it = framebuffers.find(key);
        if (it != framebuffers.end()) return it->second.Get();
        nvrhi::FramebufferDesc fd;
        for (nvrhi::ITexture* t : colors) fd.addColorAttachment(t);
        if (depth) fd.setDepthAttachment(depth);
        nvrhi::FramebufferHandle fb = device->createFramebuffer(fd);
        framebuffers.emplace(std::move(key), fb);
        cachedFramebuffers.store(framebuffers.size(), std::memory_order_relaxed);
        return fb.Get();
    }
};

Gpu::Gpu() = default;

Gpu::~Gpu() { shutdown(); }

Result<std::unique_ptr<Gpu>> Gpu::create(const GpuDesc& desc) {
    std::unique_ptr<Gpu> self(new Gpu());
    self->impl_ = std::make_unique<Impl>();
    Impl& d = *self->impl_;
    d.desc = desc;
    d.device = desc.device->nvrhi();

    std::vector<fs::path> search;
    if (!desc.shaderDir.empty()) search.push_back(desc.shaderDir);
    search.push_back(desc.engineShaderDir);
    if (desc.packagedShaders || !desc.shaderCacheDir.empty()) {
        d.shaderCache = std::make_unique<ShaderCache>(desc.packagedShaders ? std::filesystem::path() : desc.shaderCacheDir, desc.packagedShaders ? pak::mounted() : nullptr);
    }
    if (!desc.packagedShaders) {
        if (d.shaderCache && !desc.engineShaderCacheDir.empty())
            d.engineCache = std::make_unique<ShaderCache>(desc.engineShaderCacheDir, nullptr);
        auto compiler = ShaderCompiler::create(search);
        if (!compiler) return compiler.error();
        d.compiler = compiler.takeValue();
    }

    nvrhi::BindingLayoutDesc pushDesc;
    pushDesc.visibility = nvrhi::ShaderType::All;
    pushDesc.addItem(nvrhi::BindingLayoutItem::PushConstants(0, kMaxParamBytes));
    d.pushLayout = d.device->createBindingLayout(pushDesc);
    nvrhi::BindingSetDesc pushSetDesc;
    pushSetDesc.addItem(nvrhi::BindingSetItem::PushConstants(0, kMaxParamBytes));
    d.pushSet = d.device->createBindingSet(pushSetDesc, d.pushLayout);

    nvrhi::BindlessLayoutDesc resDesc;
    resDesc.visibility = nvrhi::ShaderType::All;
    resDesc.maxCapacity = kResourceCapacity;
    resDesc.layoutType = nvrhi::BindlessLayoutDesc::LayoutType::MutableSrvUavCbv;
    d.resourceLayout = d.device->createBindlessLayout(resDesc);
    nvrhi::BindlessLayoutDesc sampDesc;
    sampDesc.visibility = nvrhi::ShaderType::All;
    sampDesc.maxCapacity = kSamplerCapacity;
    sampDesc.layoutType = nvrhi::BindlessLayoutDesc::LayoutType::MutableSampler;
    d.samplerLayout = d.device->createBindlessLayout(sampDesc);
    if (!d.pushLayout || !d.pushSet || !d.resourceLayout || !d.samplerLayout) {
        return makeError(err::GPU_1, "cannot create the bindless binding layouts");
    }
    d.resourceTable = d.device->createDescriptorTable(d.resourceLayout);
    d.samplerTable = d.device->createDescriptorTable(d.samplerLayout);
    if (!d.resourceTable || !d.samplerTable) return makeError(err::GPU_1, "cannot create the bindless descriptor tables");
    // A new table has no descriptors until it is resized; writeDescriptorTable fails silently on a table of capacity 0.
    d.device->resizeDescriptorTable(d.resourceTable, kResourceCapacity, false);
    d.device->resizeDescriptorTable(d.samplerTable, kSamplerCapacity, false);
    d.resourceBase = d.resourceTable->getFirstDescriptorIndexInHeap();
    d.samplerBase = d.samplerTable->getFirstDescriptorIndexInHeap();

    // Built-in present blit (a fullscreen triangle sampling the presented texture).
    {
        PipelineRes blit;
        blit.isGraphics = true;
        blit.graphics.file = (desc.engineShaderDir / "blit.slang").string();
        blit.graphics.vertexEntry = "vsMain";
        blit.graphics.pixelEntry = "psMain";
        blit.graphics.colorFormats = {"rgba8unorm"};
        blit.graphics.cull = "none";
        auto built = d.buildPipeline(blit);
        if (!built) return makeError(err::SHADER_1, "built-in blit shader failed: " + built.error().message);
        d.blitPipeline = blit.graphicsPipeline;
        PipelineRes blitHdr = blit;
        blitHdr.graphics.colorFormats = {"rgba16float"};
        auto builtHdr = d.buildPipeline(blitHdr);
        if (!builtHdr) return makeError(err::SHADER_1, "built-in HDR blit shader failed: " + builtHdr.error().message);
        d.blitPipelineHdr = blitHdr.graphicsPipeline;
        PipelineRes blitHdr10 = blit;
        blitHdr10.graphics.colorFormats = {"rgb10a2unorm"};
        auto built10 = d.buildPipeline(blitHdr10);
        if (!built10) return makeError(err::SHADER_1, "built-in HDR10 blit shader failed: " + built10.error().message);
        d.blitPipelineHdr10 = blitHdr10.graphicsPipeline;
        auto sd = nvrhi::SamplerDesc().setAllFilters(true).setAllAddressModes(nvrhi::SamplerAddressMode::Clamp);
        d.blitSampler = d.device->createSampler(sd);
        auto slot = d.allocSamplerSlot();
        d.blitSamplerIndex = slot.value();
        d.device->writeDescriptorTable(d.samplerTable, nvrhi::BindingSetItem::Sampler(d.blitSamplerIndex, d.blitSampler));
    }
    if (desc.packagedShaders) {
        Impl* impl = &d;
        d.warmThread = std::thread([impl] { impl->warmUp(); });
    }
    return self;
}

void Gpu::shutdown() {
    if (!impl_ || !impl_->device) return;
    Impl& d = *impl_;
    // A player closing the window must not wait for the warm-up. A scripted run (nova package --verify, the B7 hitch check) sets NOVA_WARM_WAIT=1 so
    // that the warm-up of every recorded pipeline (the resolve variants take seconds each on a cold driver cache) finishes and is logged before exit.
    const char* waitWarm = std::getenv("NOVA_WARM_WAIT");
    if (!(waitWarm && waitWarm[0] == '1')) d.stopWarm = true;
    if (d.warmThread.joinable()) d.warmThread.join();
    std::lock_guard lock(d.mutex);
    d.pendingReadbacks.clear();
    d.completedReadbacks.clear();
    d.readbackCache = {};
    d.probes.clear();
    d.pixel = {};
    d.recentWrites.fill(nullptr);
    for (auto& timers : d.passTimers) timers.clear();
    d.recording.clear();
    d.slots.clear();
    d.retired.clear();
    d.framebuffers.clear();
    d.blitFramebuffer = nullptr;
    d.blitPipeline = nullptr;
    d.blitPipelineHdr = nullptr;
    d.blitPipelineHdr10 = nullptr;
    d.blitFramebufferHdr = nullptr;
    d.blitSampler = nullptr;
    d.resourceTable = nullptr;
    d.samplerTable = nullptr;
    d.pushSet = nullptr;
    d.pushLayout = nullptr;
    d.resourceLayout = nullptr;
    d.samplerLayout = nullptr;
    d.compiler.reset();
    d.device->runGarbageCollection();
    d.device = nullptr;
}

// ---- resources ---------------------------------------------------------------------------------------------------

Result<ResourceInfo> Gpu::createBuffer(const BufferDesc& desc) {
    Impl& d = *impl_;
    if (desc.size == 0) return makeError(err::GPU_7, "buffer size must be greater than 0 bytes");
    if (desc.stride != 0 && desc.size % desc.stride != 0) {
        return makeError(err::GPU_7, std::format("buffer size {} is not a multiple of stride {}", desc.size, desc.stride));
    }
    std::lock_guard lock(d.mutex);
    nvrhi::BufferDesc bd;
    bd.byteSize = desc.size;
    bd.debugName = desc.name.empty() ? "script buffer" : desc.name.c_str();
    bd.canHaveUAVs = (desc.usage & BufferUsage::Storage) != 0;
    bd.canHaveRawViews = desc.stride == 0 && (desc.usage & BufferUsage::Storage);
    bd.structStride = desc.stride;
    bd.isVertexBuffer = (desc.usage & BufferUsage::Vertex) != 0;
    bd.isIndexBuffer = (desc.usage & BufferUsage::Index) != 0;
    bd.isDrawIndirectArgs = (desc.usage & BufferUsage::Indirect) != 0;
    bd.isAccelStructBuildInput = (desc.usage & BufferUsage::AccelInput) != 0;
    bd.initialState = initialStateFor(desc.usage, false);
    bd.keepInitialState = true;
    nvrhi::BufferHandle buffer = d.device->createBuffer(bd);
    if (!buffer) return makeError(err::GPU_7, std::format("cannot create a {} byte buffer (out of video memory?)", desc.size));

    BufferRes res;
    res.buffer = buffer;
    res.size = desc.size;
    res.usage = desc.usage;
    res.stride = desc.stride;
    res.name = desc.name;
    ResourceInfo info;
    if (desc.usage & BufferUsage::Storage) {
        auto srv = d.allocResourceSlot();
        auto uav = d.allocResourceSlot();
        if (!srv || !uav) return makeError(err::GPU_7, "descriptor table is full");
        res.srv = srv.value();
        res.uav = uav.value();
        nvrhi::BindingSetItem srvItem = desc.stride ? nvrhi::BindingSetItem::StructuredBuffer_SRV(res.srv, buffer) : nvrhi::BindingSetItem::RawBuffer_SRV(res.srv, buffer);
        nvrhi::BindingSetItem uavItem = desc.stride ? nvrhi::BindingSetItem::StructuredBuffer_UAV(res.uav, buffer) : nvrhi::BindingSetItem::RawBuffer_UAV(res.uav, buffer);
        d.device->writeDescriptorTable(d.resourceTable, srvItem);
        d.device->writeDescriptorTable(d.resourceTable, uavItem);
        info.srvIndex = d.resourceBase + res.srv;
        info.uavIndex = d.resourceBase + res.uav;
    }
    Slot slot;
    slot.value = std::move(res);
    info.id = d.allocate(std::move(slot), generation_.load());
    return info;
}

Result<ResourceInfo> Gpu::createTexture(const TextureDesc& desc) {
    Impl& d = *impl_;
    auto parsed = option(kFormats, "TextureDesc.format", desc.format);
    if (!parsed)
        return parsed.error();
    const auto format = parsed.value();
    if (desc.width == 0 || desc.height == 0 || desc.depth == 0 || desc.arrayLayers == 0 || desc.mipLevels == 0) {
        return makeError(err::GPU_7, "texture width, height, depth, arrayLayers and mipLevels must all be at least 1");
    }
    if (desc.depth > 1 && desc.arrayLayers > 1)
        return makeError(err::GPU_7, "3D textures cannot also have array layers");
    if (desc.usage == 0) return makeError(err::GPU_7, "texture usage must include at least one bit (Sampled, Storage, RenderTarget, ...)");
    if (nvrhi::getFormatInfo(format).blockSize > 1 && (desc.usage & (TextureUsage::Storage | TextureUsage::RenderTarget | TextureUsage::DepthStencil)) != 0) {
        return makeError(err::GPU_7, "block-compressed formats (bc1..bc7) can only be sampled and copied to: drop Storage/RenderTarget from the usage");
    }
    std::lock_guard lock(d.mutex);
    nvrhi::TextureDesc td;
    td.width = desc.width;
    td.height = desc.height;
    td.depth = desc.depth;
    td.arraySize = desc.arrayLayers;
    td.mipLevels = desc.mipLevels;
    td.format = format;
    td.dimension = desc.depth > 1 ? nvrhi::TextureDimension::Texture3D
                   : desc.arrayLayers > 1 ? nvrhi::TextureDimension::Texture2DArray
                                          : nvrhi::TextureDimension::Texture2D;
    td.isRenderTarget = (desc.usage & (TextureUsage::RenderTarget | TextureUsage::DepthStencil)) != 0;
    if (desc.srgbView && (format != nvrhi::Format::RGBA8_UNORM || !(desc.usage & TextureUsage::Sampled)))
        return makeError(err::GPU_7, "srgbView requires rgba8unorm with Sampled usage");
    td.isTypeless = desc.srgbView;
    td.isUAV = (desc.usage & TextureUsage::Storage) != 0;
    td.initialState = initialStateFor(desc.usage, true);
    td.keepInitialState = true;
    td.debugName = desc.name.empty() ? "script texture" : desc.name.c_str();
    nvrhi::TextureHandle texture = d.device->createTexture(td);
    if (!texture) return makeError(err::GPU_7, "cannot create the texture (unsupported format/usage combination or out of video memory)");

    TextureRes res;
    res.texture = texture;
    res.lastWrite.resize(desc.mipLevels);
    res.desc = desc;
    res.format = format;
    ResourceInfo info;
    // Reserve all views before publishing any of them. A near-full heap must not leak the first slot.
    const bool sampled = (desc.usage & TextureUsage::Sampled) != 0;
    const size_t count = size_t(sampled) + size_t(td.isUAV) + size_t(desc.srgbView);
    if (d.freeResourceSlots.size() + kResourceCapacity - d.nextResourceSlot < count)
        return makeError(err::GPU_7, std::format("texture '{}' needs {} free descriptors", desc.name, count));
    if (sampled)
        res.srv = d.allocResourceSlot().value();
    if (td.isUAV)
        res.uav = d.allocResourceSlot().value();
    if (desc.srgbView)
        res.srgb = d.allocResourceSlot().value();
    nvrhi::TextureSubresourceSet mip0(0, 1, 0, nvrhi::TextureSubresourceSet::AllArraySlices);
    if ((sampled &&
         !d.device->writeDescriptorTable(d.resourceTable, nvrhi::BindingSetItem::Texture_SRV(res.srv, texture))) ||
        (td.isUAV && !d.device->writeDescriptorTable(
                         d.resourceTable, nvrhi::BindingSetItem::Texture_UAV(res.uav, texture, format, mip0))) ||
        (desc.srgbView &&
         !d.device->writeDescriptorTable(
             d.resourceTable, nvrhi::BindingSetItem::Texture_SRV(res.srgb, texture, nvrhi::Format::SRGBA8_UNORM)))) {
        for (uint32_t index : {res.srv, res.uav, res.srgb})
            if (index != kInvalidIndex)
                d.freeResourceSlots.push_back(index);
        return makeError(err::GPU_7, "cannot create texture views for " + desc.name);
    }
    if (sampled)
        info.srvIndex = d.resourceBase + res.srv;
    if (td.isUAV)
        info.uavIndex = d.resourceBase + res.uav;
    if (desc.srgbView)
        info.srgbIndex = d.resourceBase + res.srgb;
    Slot slot;
    slot.value = std::move(res);
    info.id = d.allocate(std::move(slot), generation_.load());
    return info;
}

Result<ResourceInfo> Gpu::createSampler(const SamplerDesc& desc) {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    auto filter = option(kFilter, "SamplerDesc.filter", desc.filter);
    if (!filter)
        return filter.error();
    auto address = option(kAddress, "SamplerDesc.address", desc.address);
    if (!address)
        return address.error();
    auto min = desc.minFilter.empty() ? filter : option(kFilter, "SamplerDesc.minFilter", desc.minFilter);
    if (!min)
        return min.error();
    auto mag = desc.magFilter.empty() ? filter : option(kFilter, "SamplerDesc.magFilter", desc.magFilter);
    if (!mag)
        return mag.error();
    auto mip = desc.mipFilter.empty() ? filter : option(kFilter, "SamplerDesc.mipFilter", desc.mipFilter);
    if (!mip)
        return mip.error();
    auto u = desc.addressU.empty() ? address : option(kAddress, "SamplerDesc.addressU", desc.addressU);
    if (!u)
        return u.error();
    auto v = desc.addressV.empty() ? address : option(kAddress, "SamplerDesc.addressV", desc.addressV);
    if (!v)
        return v.error();
    auto w = desc.addressW.empty() ? address : option(kAddress, "SamplerDesc.addressW", desc.addressW);
    if (!w)
        return w.error();
    if (!std::isfinite(desc.maxAnisotropy) || desc.maxAnisotropy < 1.0f || desc.maxAnisotropy > 16.0f)
        return makeError(err::GPU_7, "sampler maxAnisotropy must be finite and within 1..16");
    auto sd = nvrhi::SamplerDesc()
                  .setMinFilter(min.value())
                  .setMagFilter(mag.value())
                  .setMipFilter(mip.value())
                  .setAddressU(u.value())
                  .setAddressV(v.value())
                  .setAddressW(w.value());
    // The anisotropy cap applies to all-linear filtering. D3D12 anisotropy would
    // replace explicit point filters, so any point axis uses the basic filter.
    sd.maxAnisotropy = min.value() && mag.value() && mip.value() ? desc.maxAnisotropy : 1.0f;
    nvrhi::SamplerHandle sampler = d.device->createSampler(sd);
    auto slot = d.allocSamplerSlot();
    if (!sampler || !slot) return makeError(err::GPU_7, "cannot create the sampler");
    SamplerRes res;
    res.sampler = sampler;
    res.index = slot.value();
    d.device->writeDescriptorTable(d.samplerTable, nvrhi::BindingSetItem::Sampler(res.index, sampler));
    ResourceInfo info;
    info.srvIndex = d.samplerBase + res.index;
    Slot s;
    s.value = std::move(res);
    info.id = d.allocate(std::move(s), generation_.load());
    return info;
}

Result<void> Gpu::validateTextureCopy(Id source, Id destination) const {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    const auto* src = d.findAs<TextureRes>(source);
    const auto* dst = d.findAs<TextureRes>(destination);
    if (!src || !dst || !src->texture || !dst->texture || source == destination)
        return makeError(err::GPU_7, "copyTexture needs two distinct live textures");
    const auto& a = src->desc;
    const auto& b = dst->desc;
    if (a.width != b.width || a.height != b.height || a.depth != b.depth || a.arrayLayers != b.arrayLayers ||
        a.mipLevels != b.mipLevels || src->format != dst->format) {
        auto layout = [](const TextureDesc& t) {
            return std::format("'{}' {}x{}x{} {} layers={} mips={}", t.name, t.width, t.height, t.depth, t.format,
                               t.arrayLayers, t.mipLevels);
        };
        return makeError(err::GPU_7, "copyTexture needs matching layouts: " + layout(a) + " -> " + layout(b));
    }
    return {};
}

Result<void> Gpu::validateTextureUpload(Id texture, uint32_t mip, uint32_t layer, uint32_t rowPitch, size_t byteCount) const {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    auto* res = d.findAs<TextureRes>(texture);
    if (!res || !res->texture) return makeError(err::GPU_7, "writeTexture needs a live texture");
    const auto& td = res->texture->getDesc();
    if (mip >= td.mipLevels || layer >= td.arraySize)
        return makeError(err::GPU_7, "writeTexture mip or array layer is outside the texture");
    const auto& fi = nvrhi::getFormatInfo(td.format);
    const size_t rows = (std::max(1u, td.height >> mip) + fi.blockSize - 1) / fi.blockSize;
    const size_t rowBytes = size_t((std::max(1u, td.width >> mip) + fi.blockSize - 1) / fi.blockSize) * fi.bytesPerBlock;
    const size_t pitch = rowPitch ? rowPitch : rowBytes;
    const size_t slices = td.dimension == nvrhi::TextureDimension::Texture3D ? std::max(1u, td.depth >> mip) : 1u;
    const size_t needed = (slices * rows - 1) * pitch + rowBytes;
    if (pitch < rowBytes || byteCount < needed)
        return makeError(err::GPU_7, std::format("writeTexture needs row pitch >= {} and {} bytes, got pitch {} and {} bytes", rowBytes, needed, pitch, byteCount));
    return {};
}

bool Gpu::rayTracingSupported() const {
    Impl& d = *impl_;
    return d.device && d.device->queryFeatureSupport(nvrhi::Feature::RayTracingAccelStruct) && d.device->queryFeatureSupport(nvrhi::Feature::RayQuery);
}

Result<ResourceInfo> Gpu::createAccelStruct(const AccelStructDesc& desc) {
    Impl& d = *impl_;
    if (!rayTracingSupported()) return makeError(err::GPU_7, "this GPU does not support DXR 1.1 ray tracing (acceleration structures and ray queries)");
    std::lock_guard lock(d.mutex);
    AccelRes res;
    res.name = desc.name;
    nvrhi::rt::AccelStructDesc ad;
    ad.debugName = desc.name.empty() ? "script accel struct" : desc.name;
    ad.buildFlags = nvrhi::rt::AccelStructBuildFlags::PreferFastTrace;
    if (desc.allowUpdate) ad.buildFlags = ad.buildFlags | nvrhi::rt::AccelStructBuildFlags::AllowUpdate;
    if (desc.kind == "tlas") {
        if (desc.maxInstances == 0) return makeError(err::GPU_7, "a TLAS needs maxInstances > 0");
        res.top = true;
        ad.isTopLevel = true;
        ad.topLevelMaxInstances = desc.maxInstances;
    } else if (desc.kind == "blas") {
        auto* vb = d.findAs<BufferRes>(desc.vertexBuffer);
        auto* ib = d.findAs<BufferRes>(desc.indexBuffer);
        if (!vb || !ib) return makeError(err::GPU_7, "a BLAS needs live vertex and index buffers (BufferUsage.AccelInput)");
        if (desc.vertexCount == 0 || desc.indexCount == 0 || desc.indexCount % 3 != 0 || desc.vertexStride < 12) {
            return makeError(err::GPU_7, "a BLAS needs vertexCount > 0, vertexStride >= 12 and a multiple of 3 indices");
        }
        if (!(vb->usage & BufferUsage::AccelInput) || !(ib->usage & BufferUsage::AccelInput)) {
            return makeError(err::GPU_7, "the vertex and index buffers of a BLAS must be created with BufferUsage.AccelInput");
        }
        nvrhi::rt::GeometryDesc g;
        g.geometryType = nvrhi::rt::GeometryType::Triangles;
        g.flags = desc.opaque ? nvrhi::rt::GeometryFlags::Opaque : nvrhi::rt::GeometryFlags::None;
        auto& t = g.geometryData.triangles;
        t.indexBuffer = ib->buffer;
        t.indexOffset = desc.indexOffset;
        t.indexFormat = nvrhi::Format::R32_UINT;
        t.indexCount = desc.indexCount;
        t.vertexBuffer = vb->buffer;
        t.vertexOffset = desc.vertexOffset;
        t.vertexFormat = nvrhi::Format::RGB32_FLOAT;
        t.vertexStride = desc.vertexStride;
        t.vertexCount = desc.vertexCount;
        ad.bottomLevelGeometries.push_back(g);
        res.geometry = g;
    } else {
        return makeError(err::GPU_7, "AccelStructDesc.kind must be \"blas\" or \"tlas\"");
    }
    res.as = d.device->createAccelStruct(ad);
    if (!res.as) return makeError(err::GPU_7, "cannot create the acceleration structure (out of video memory?)");
    ResourceInfo info;
    if (res.top) {
        auto srv = d.allocResourceSlot();
        if (!srv) return srv.error();
        res.srv = srv.value();
        if (!d.desc.device->writeAccelStructDescriptor(d.resourceBase + res.srv, res.as)) return makeError(err::GPU_7, "cannot write the acceleration structure descriptor");
        info.srvIndex = d.resourceBase + res.srv;
    }
    Slot slot;
    slot.value = std::move(res);
    info.id = d.allocate(std::move(slot), generation_.load());
    return info;
}

Result<PipelineInfo> Gpu::createComputePipeline(const ComputePipelineDesc& desc) {
    if (!validDefines(desc.defines))
        return makeError(err::GPU_7, "invalid compute macro: empty or contains a manifest delimiter");
    Impl& d = *impl_;
    const auto t0 = std::chrono::steady_clock::now();
    PipelineRes res;
    const std::string line = descLine(desc);
    Gpu::Impl::GameBuild gameBuild{d, line};
    if (!d.takePrebuilt(line, res)) {
        gameBuild.pending = true;
        res.compute = desc;
        if (auto built = d.buildPipeline(res); !built) {
            log::write(log::Level::Error, "shader", built.error().code, built.error().message, built.error().code->hint,
                       diagnosticSource(built.error().message));
            return built.error();
        }
    }
    d.noteCreated(line, desc.name.empty() ? desc.file : desc.name, res.origin, std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count());
    PipelineInfo info;
    info.layoutJson = res.layoutJson;
    for (int i = 0; i < 3; ++i) info.threadGroup[i] = res.threadGroup[i];
    std::lock_guard lock(d.mutex);
    Slot s;
    s.value = std::move(res);
    info.id = d.allocate(std::move(s), generation_.load());
    return info;
}

Result<PipelineInfo> Gpu::createGraphicsPipeline(const GraphicsPipelineDesc& desc) {
    if (!validDefines(desc.defines))
        return makeError(err::GPU_7, "invalid graphics macro: empty or contains a manifest delimiter");
    Impl& d = *impl_;
    const auto t0 = std::chrono::steady_clock::now();
    PipelineRes res;
    const std::string line = descLine(desc);
    Gpu::Impl::GameBuild gameBuild{d, line};
    if (!d.takePrebuilt(line, res)) {
        gameBuild.pending = true;
        res.isGraphics = true;
        res.graphics = desc;
        if (auto built = d.buildPipeline(res); !built) {
            log::write(log::Level::Error, "shader", built.error().code, built.error().message, built.error().code->hint,
                       diagnosticSource(built.error().message));
            return built.error();
        }
    }
    d.noteCreated(line, desc.name.empty() ? desc.file : desc.name, res.origin, std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count());
    PipelineInfo info;
    info.layoutJson = res.layoutJson;
    std::lock_guard lock(d.mutex);
    Slot s;
    s.value = std::move(res);
    info.id = d.allocate(std::move(s), generation_.load());
    return info;
}

Result<void> Gpu::destroy(Id id) {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    if (!d.find(id)) return makeError(err::HANDLE_1, "the GPU object was already disposed or never existed");
    d.destroyLocked(id);
    return {};
}

uint64_t Gpu::bufferBytes(Id id) const {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    auto* b = d.findAs<BufferRes>(id);
    return b ? b->size : 0;
}

void* Gpu::nativeBuffer(Id id) const {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    auto* b = d.findAs<BufferRes>(id);
    if (!b || !b->buffer) return nullptr;
    return b->buffer->getNativeObject(nvrhi::ObjectTypes::D3D12_Resource).pointer;
}

void* Gpu::nativeTexture(Id id) const {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    auto* t = d.findAs<TextureRes>(id);
    if (!t || !t->texture) return nullptr;
    return t->texture->getNativeObject(nvrhi::ObjectTypes::D3D12_Resource).pointer;
}

rhi::Device* Gpu::rhiDevice() const { return impl_->desc.device; }

bool Gpu::valid(Id id) const {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    return d.find(id) != nullptr;
}

Result<void> Gpu::setPersistent(Id id, bool persistent) {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    Slot* s = d.find(id);
    if (!s) return makeError(err::HANDLE_1, "the GPU object was already disposed or never existed");
    s->persistent = persistent;
    return {};
}

uint32_t Gpu::beginGeneration() { return ++generation_; }

void Gpu::releaseBefore(uint32_t generation) {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    for (size_t i = 0; i < d.slots.size(); ++i) {
        Slot& s = d.slots[i];
        if (s.alive && !s.persistent && s.created < generation) {
            d.destroyLocked(makeId(static_cast<uint32_t>(i), s.generation));
        }
    }
}

std::vector<std::string> Gpu::debugInventory() const {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    std::vector<std::string> out;
    for (const Slot& s : d.slots) {
        if (!s.alive) continue;
        if (auto* b = std::get_if<BufferRes>(&s.value)) out.push_back("buffer " + b->name);
        else if (auto* t = std::get_if<TextureRes>(&s.value)) out.push_back("texture " + t->desc.name);
        else if (auto* a = std::get_if<AccelRes>(&s.value)) out.push_back("accel " + a->name);
        else if (std::holds_alternative<SamplerRes>(s.value)) out.push_back("sampler");
        else out.push_back("pipeline");
    }
    return out;
}

// ---- commands -------------------------------------------------------------------------------------------------------

uint64_t Gpu::record(Command command) {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    uint64_t ticket = 0;
    if (auto* rb = std::get_if<CmdReadBuffer>(&command)) ticket = rb->ticket = d.nextTicket++;
    else if (auto* rt = std::get_if<CmdReadTexture>(&command)) ticket = rt->ticket = d.nextTicket++;
    d.recording.push_back(std::move(command));
    return ticket;
}

std::shared_ptr<FrameCommands> Gpu::takeFrame(uint64_t frame) {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    d.currentFrame = frame;
    auto out = std::make_shared<FrameCommands>();
    out->list = std::move(d.recording);
    d.recording.clear();
    out->frame = frame;
    return out;
}

uint64_t Gpu::setReadbackCacheLimit(uint64_t bytes) {
    std::lock_guard lock(impl_->mutex);
    auto& cache = impl_->readbackCache;
    const uint64_t previous = cache.maxBytes;
    cache.maxBytes = bytes;
    while (cache.bytes > bytes) cache.discardOldest();
    return previous;
}

std::vector<ReadbackResult> Gpu::pollReadbacks() {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    std::vector<ReadbackResult> out = std::move(d.completedReadbacks);
    d.completedReadbacks.clear();
    return out;
}

Result<PipelineInfo> Gpu::pipelineInfo(Id id) {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    auto* p = d.findAs<PipelineRes>(id);
    if (!p) return makeError(err::HANDLE_1, "pipelineInfo: the pipeline was disposed or never existed");
    PipelineInfo info;
    info.id = id;
    info.layoutJson = p->layoutJson;
    info.threadGroup = {p->threadGroup[0], p->threadGroup[1], p->threadGroup[2]};
    return info;
}

uint32_t Gpu::pipelineVersion(Id id) {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    auto* p = d.findAs<PipelineRes>(id);
    return p ? p->version : 0;
}

Gpu::ReloadStats Gpu::reloadAllShaders() {
    std::vector<fs::path> all;
    {
        std::lock_guard lock(impl_->mutex);
        for (Slot& s : impl_->slots) {
            auto* p = s.alive ? std::get_if<PipelineRes>(&s.value) : nullptr;
            if (p) all.insert(all.end(), p->deps.begin(), p->deps.end());
        }
    }
    return shadersChanged(all);
}

Gpu::ReloadStats Gpu::shadersChanged(const std::vector<fs::path>& files) {
    ReloadStats stats;
    Impl& d = *impl_;
    std::vector<std::string> changed;
    for (const fs::path& f : files) changed.push_back(normalizeKey(f));
    std::vector<Id> affected;
    {
        std::lock_guard lock(d.mutex);
        for (size_t i = 0; i < d.slots.size(); ++i) {
            Slot& s = d.slots[i];
            auto* p = s.alive ? std::get_if<PipelineRes>(&s.value) : nullptr;
            if (!p) continue;
            // A newly added project override is not part of the previous program's dependencies.
            if (!p->deps.empty() &&
                p->deps.front() != d.resolveShader(p->isGraphics ? p->graphics.file : p->compute.file)) {
                affected.push_back(makeId(static_cast<uint32_t>(i), s.generation));
                continue;
            }
            for (const fs::path& dep : p->deps) {
                const auto candidate = dep == p->deps.front() ? fs::path{} : d.projectImport(dep);
                if (std::find(changed.begin(), changed.end(), normalizeKey(dep)) != changed.end() ||
                    (!candidate.empty() &&
                     std::find(changed.begin(), changed.end(), normalizeKey(candidate)) != changed.end())) {
                    affected.push_back(makeId(static_cast<uint32_t>(i), s.generation));
                    break;
                }
            }
        }
    }
    stats.matched = affected.size();
    for (Id id : affected) {
        PipelineRes copy;
        {
            std::lock_guard lock(d.mutex);
            if (auto* p = d.findAs<PipelineRes>(id)) copy = *p;
            else continue;
        }
        auto started = std::chrono::steady_clock::now();
        PipelineRes fresh = copy;
        fresh.version = copy.version + 1;
        fresh.computePipeline = nullptr;
        fresh.graphicsPipeline = nullptr;
        fresh.meshletPipeline = nullptr;
        auto built = d.buildPipeline(fresh);
        const std::string file = fresh.isGraphics ? fresh.graphics.file : fresh.compute.file;  // copy: fresh is moved below
        if (!built) {
            ++stats.failed;
            log::write(log::Level::Error, "shader", built.error().code,
                       std::format("hot reload of '{}' failed, the previous version keeps running:\n{}", file,
                                   built.error().message),
                       built.error().code->hint, diagnosticSource(built.error().message));
            continue;
        }
        {
            std::lock_guard lock(d.mutex);
            if (auto* p = d.findAs<PipelineRes>(id)) {
                // The old pipeline stays alive in `retired` until the GPU is done with it.
                Retired r;
                r.frame = d.currentFrame + 1;
                r.keep = std::make_unique<PipelineRes>(*p);
                d.retired.push_back(std::move(r));
                *p = std::move(fresh);
                ++stats.installed;
            } else
                continue;
        }
        double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
        nlohmann::json data = {{"unix_ms", unixMillis()}, {"file", file}, {"compile_ms", ms}};
        log::write(log::Level::Info, "shader", nullptr, std::format("shader '{}' reloaded in {:.0f} ms", file, ms), {}, {}, data.dump());
    }
    return stats;
}

// ---- render thread ----------------------------------------------------------------------------------------------------

uint64_t Gpu::commandErrorCount() const {
    return impl_->commandErrors.load(std::memory_order_relaxed);
}

Gpu::Presentation Gpu::presentation() const {
    std::lock_guard lock(impl_->mutex);
    return impl_->presentation;
}

std::vector<PassTiming> Gpu::passTimings() const {
    std::lock_guard lock(impl_->mutex);
    return impl_->latestTimings;
}

void Gpu::recordFrameTime(uint64_t frame, double ms) {
    std::lock_guard lock(impl_->mutex);
    impl_->frameTimes[frame] = ms;
    while (impl_->frameTimes.size() > 16) impl_->frameTimes.erase(impl_->frameTimes.begin());
}

bool Gpu::latestFrameTimings(FrameTimings& out) const {
    std::lock_guard lock(impl_->mutex);
    if (!impl_->latestPassTimingsComplete) return false;
    for (auto it = impl_->timingHistory.rbegin(); it != impl_->timingHistory.rend(); ++it) {
        auto t = impl_->frameTimes.find(it->first);
        if (t == impl_->frameTimes.end()) continue;
        out.frame = it->first;
        out.totalMs = t->second;
        out.passes = it->second;
        return true;
    }
    return false;
}

void Gpu::finishNativeProbes() {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    if (d.completedProbes == d.probes.size() && !d.pixel.after)
        return;
    d.desc.device->waitIdle();
    d.completeProbes(UINT64_MAX);
}

Gpu::PixelSample Gpu::pixelSample() const {
    std::lock_guard lock(impl_->mutex);
    return impl_->pixel.sample;
}

std::vector<Gpu::NativeSample> Gpu::nativeSamples() const {
    std::lock_guard lock(impl_->mutex);
    std::vector<NativeSample> samples;
    for (const auto& probe : impl_->probes) samples.push_back(probe.sample);
    return samples;
}

void Gpu::frameCompleted(uint64_t completedFrame) {
    Impl& d = *impl_;
    std::lock_guard lock(d.mutex);
    {
        const size_t slot = completedFrame % rhi::kTimerSlots;
        if (d.passTimerFrame[slot] == completedFrame && d.passTimersIncomplete[slot]) {
            // The fence has completed, so release the partial frame's queries for later frames.
            // Never expose the measured prefix as the time of the full frame.
            d.passTimers[slot].clear();
            d.passTimersUsed[slot] = 0;
            d.latestTimings.clear();
            // Do not pair a pre-overflow frame while waiting for the first new whole-frame timestamp.
            d.timingHistory.clear();
            d.latestPassTimingsComplete = false;
        } else if (d.passTimerFrame[slot] == completedFrame && d.passTimersUsed[slot] > 0) {
            std::vector<PassTiming> timings;
            for (size_t i = 0; i < d.passTimersUsed[slot]; ++i) {
                auto& t = d.passTimers[slot][i];
                if (d.device->pollTimerQuery(t.query)) timings.push_back({t.name, d.device->getTimerQueryTime(t.query) * 1000.0, t.timingKey});
            }
            d.timingHistory[completedFrame] = timings;
            while (d.timingHistory.size() > 16) d.timingHistory.erase(d.timingHistory.begin());
            d.latestPassTimingsComplete = timings.size() == d.passTimersUsed[slot];
            if (d.latestPassTimingsComplete) d.latestTimings = std::move(timings);
            else {
                d.timingHistory.clear();
                d.latestTimings.clear();
            }
        }
    }
    std::set<Id> releasedTargets;
    while (!d.retired.empty() && d.retired.front().frame <= completedFrame) {
        Retired& r = d.retired.front();
        if (const auto* texture = std::get_if<std::unique_ptr<TextureRes>>(&r.keep);
            texture && ((*texture)->desc.usage & (TextureUsage::RenderTarget | TextureUsage::DepthStencil)))
            releasedTargets.insert(r.id);
        d.freeResourceSlots.insert(d.freeResourceSlots.end(), r.resourceSlots.begin(), r.resourceSlots.end());
        d.freeSamplerSlots.insert(d.freeSamplerSlots.end(), r.samplerSlots.begin(), r.samplerSlots.end());
        d.retired.pop_front();
    }
    if (!releasedTargets.empty()) {
        // A cached framebuffer owns its textures. Evict after replay, including draws recorded before dispose().
        std::erase_if(d.framebuffers, [&](const auto& entry) {
            const auto& [colors, depth] = entry.first;
            return releasedTargets.contains(depth) ||
                   std::any_of(colors.begin(), colors.end(), [&](Id id) { return releasedTargets.contains(id); });
        });
        d.cachedFramebuffers.store(d.framebuffers.size(), std::memory_order_relaxed);
    }
    d.completeProbes(completedFrame);
    d.readbackCache.expire(completedFrame);
    auto it = d.pendingReadbacks.begin();
    while (it != d.pendingReadbacks.end()) {
        if (it->frame > completedFrame) {
            ++it;
            continue;
        }
        ReadbackResult result;
        result.ticket = it->ticket;
        auto copy = [&](const void* mapped, size_t pitch) {
            if (!it->rowBytes || pitch < it->rowBytes || !it->rows || pitch > SIZE_MAX / it->rows) {
                log::warn(err::GPU_7, "gpu", "invalid row pitch {} for readback {} ({} bytes per row)", pitch,
                          it->ticket, it->rowBytes);
                result.failed = true;
                return;
            }
            const size_t bytes = pitch * it->rows;
            auto storage = it->allocate ? it->allocate(bytes) : std::make_shared_for_overwrite<uint8_t[]>(bytes);
            if (!storage) {
                result.failed = true;
                log::warn(err::GPU_7, "gpu", "cannot allocate {} CPU bytes for readback {}", bytes, it->ticket);
                return;
            }
            if (pitch == it->rowBytes) {
                std::memcpy(storage.get(), mapped, bytes);
            } else {
                // GPU padding (including the end of the final row) is not part of the source footprint.
                for (size_t offset = 0; offset < bytes; offset += pitch) {
                    std::memcpy(storage.get() + offset, static_cast<const uint8_t*>(mapped) + offset, it->rowBytes);
                    std::memset(storage.get() + offset + it->rowBytes, 0, pitch - it->rowBytes);
                }
            }
            result.data = {std::move(storage), bytes};
            d.readbackCache.deliveredBytes += bytes;
            if (it->allocate)
                d.readbackCache.directBytes += bytes;
        };
        if (it->buffer) {
            void* mapped = d.device->mapBuffer(it->buffer, nvrhi::CpuAccessMode::Read);
            if (mapped) {
                copy(mapped, it->rowBytes);
                d.device->unmapBuffer(it->buffer);
                d.readbackCache.recycle(std::move(it->buffer), completedFrame);
            } else {
                result.failed = true;
            }
        } else if (it->texture) {
            size_t rowPitch = 0;
            void* mapped = d.device->mapStagingTexture(it->texture, nvrhi::TextureSlice(), nvrhi::CpuAccessMode::Read, &rowPitch);
            if (mapped) {
                copy(mapped, rowPitch);
                result.rowPitch = static_cast<uint32_t>(rowPitch);
                result.width = it->width;
                result.height = it->height;
                result.format = it->format;
                d.device->unmapStagingTexture(it->texture);
            } else {
                result.failed = true;
            }
        }
        d.completedReadbacks.push_back(std::move(result));
        it = d.pendingReadbacks.erase(it);
    }
}

// NVRHI requires the push constant size to equal the root signature's; the layouts always declare kMaxParamBytes.
static void setParams(nvrhi::ICommandList* cmd, const void* data, size_t size) {
    uint32_t words[kMaxParamBytes / 4] = {};
    if (size)
        std::memcpy(words, data, size);
    cmd->setPushConstants(words, kMaxParamBytes);
}

static constexpr size_t kTraceSteps = Gpu::Presentation::maxTraceSteps;

static TextureInput textureInput(const TextureRes& resource, Id id, uint32_t mip) {
    const auto& version = resource.lastWrite[mip];
    return {id, mip, version, bool(version)};
}

// Follow the versions visible when each command was recorded. Direct bindings
// still cannot establish shader branches, coverage or indirect table reads.
static void traceBlit(Gpu::Presentation::Blit& blit, Id source, const TextureRes& texture) {
    blit.source = source;
    blit.sourceName = texture.desc.name;
    std::array<TextureInput, kTraceSteps> pending{};
    size_t roots = 1;
    // blit.slang samples the full UV range with a trilinear sampler. Hardware
    // derivatives and LOD precision are not observed. Report both candidate levels.
    const double scale = std::max(double(blit.width) / blit.targetWidth, double(blit.height) / blit.targetHeight);
    const double lod = std::clamp(std::log2(scale), 0.0, double(texture.desc.mipLevels - 1));
    const auto mip = static_cast<uint32_t>(lod);
    pending[0] = textureInput(texture, source, mip);
    if (lod > mip)
        pending[roots++] = textureInput(texture, source, mip + 1);
    size_t count = roots;
    blit.producers.reserve(kTraceSteps);
    for (size_t current = 0; current < count; ++current) {
        const auto& ref = pending[current];
        auto& step = blit.producers.emplace_back();
        step.mip = ref.mip;
        step.estimatedBlitMip = texture.desc.mipLevels > 1 && current < roots;
        step.texture = ref.id;
        const auto write = ref.version.lock();
        if (!write) {
            step.operation = ref.known ? "expired" : "unresolved";
            blit.truncated |= ref.known;
            continue;
        }
        step.operation = write->operation;
        step.writeFrame = write->frame;
        step.commandIndex = write->command;
        step.region = write->region;
        step.entry = write->entry;
        blit.truncated |= write->truncated;
        if (write->program) {
            auto& uses = blit.programs;
            const auto found = std::find_if(uses.begin(), uses.end(), [&](const auto& use) {
                return use.pipeline == write->pipeline && use.program == write->program;
            });
            step.program = static_cast<size_t>(found - uses.begin());
            if (found == uses.end())
                uses.push_back({write->pipeline, write->program, 0});
        }
        for (const auto& input : write->inputs) {
            // A shared dependency is one node. The same texture written again is a different one.
            size_t existing = 0;
            for (; existing < count; ++existing) {
                const auto& other = pending[existing];
                if (other.id == input.id && other.mip == input.mip && !other.version.owner_before(input.version) &&
                    !input.version.owner_before(other.version))
                    break;
            }
            if (existing == count) {
                if (count == kTraceSteps) {
                    blit.truncated = true;
                    continue;
                }
                pending[count++] = input;
            }
            step.inputs.push_back(existing);
            if (input.role == TextureInput::Role::Depth)
                step.depthInput = existing;
            if (input.role == TextureInput::Role::Blend)
                step.blendInputs.push_back(existing);
        }
    }
}

void Gpu::execute(const FrameCommands& frame, nvrhi::ICommandList* cmd, nvrhi::ITexture* sdrTarget,
                  nvrhi::ITexture* hdrTarget, FrameActivity* activity) {
    Impl& d = *impl_;
    FrameActivity local{};
    auto& recorded = activity ? *activity : local;
    // Immutable packet entries, appended only after reaching command-list recording.
    std::vector<Presentation::ProgramUse> programs;
    std::unordered_map<const Presentation::Program*, size_t> indices;
    // Called only after the command reached the GPU command list, under d.mutex.
    auto version = [&](const Command& command, const char* operation) {
        auto write = std::make_shared<TextureWrite>();
        write->frame = frame.frame;
        write->command = static_cast<size_t>(&command - frame.list.data());
        write->operation = operation;
        d.recentWrites[d.nextWrite++ % d.recentWrites.size()] = write;
        return write;
    };
    auto input = [&](TextureWrite& write, Id id, uint32_t mip = 0, bool shader = true,
                     TextureInput::Role role = TextureInput::Role::Direct) {
        const auto* t = d.recorded<TextureRes>(id);
        if (!t)
            return;  // direct bindings also contain buffers
        if (std::any_of(write.inputs.begin(), write.inputs.end(),
                        [&](const auto& ref) { return ref.id == id && ref.mip == mip; }))
            return;
        if (mip >= t->lastWrite.size() || write.inputs.size() >= kTraceSteps) {
            write.truncated = true;
            return;
        }
        if (shader && (t->desc.mipLevels > 1 || t->desc.arrayLayers > 1))
            write.truncated = true;
        write.inputs.push_back(textureInput(*t, id, mip));
        write.inputs.back().role = role;
    };
    auto recordProgram = [&](const Command& command, const auto& c, const char* op,
                             std::shared_ptr<const Presentation::Program> program) {
        const auto [it, added] = indices.try_emplace(program.get(), programs.size());
        if (added)
            programs.push_back({c.pipeline, program});
        ++programs[it->second].commands;
        std::lock_guard lock(d.mutex);
        std::shared_ptr<TextureWrite> write;
        auto output = [&](Id id) {
            auto* t = d.recorded<TextureRes>(id);
            if (!t)
                return;
            if (!write) {
                write = version(command, op);
                write->pipeline = c.pipeline;
                write->program = program;
                write->inputs.reserve(
                    std::min(kTraceSteps, c.reads.size() + size_t(program->depthTest) + size_t(program->blend)));
                if constexpr (std::is_same_v<std::decay_t<decltype(c)>, CmdDraw>) {
                    if (c.depthTarget && program->depthTest)
                        input(*write, c.depthTarget, 0, false, TextureInput::Role::Depth);
                    if (program->blend)
                        for (Id color : c.colorTargets) input(*write, color, 0, false, TextureInput::Role::Blend);
                }
                for (Id read : c.reads) input(*write, read);
            }
            t->lastWrite[0] = write;
        };
        if constexpr (std::is_same_v<std::decay_t<decltype(c)>, CmdDraw>) {
            // Attachment clears precede testing and blending, and apply to every mip.
            auto clear = [&](Id id) {
                auto& mips = d.recorded<TextureRes>(id)->lastWrite;
                std::fill(mips.begin(), mips.end(), version(command, "clear"));
            };
            if (c.clearColor)
                for (Id id : c.colorTargets) clear(id);
            if (c.clearDepth && c.depthTarget)
                clear(c.depthTarget);
            for (Id id : c.colorTargets) output(id);
            if (c.depthTarget && program->depthWrite)
                output(c.depthTarget);
        }
        for (Id id : c.writes) output(id);
    };
    recorded = {};
    if (frame.list.empty()) return;
    nvrhi::IDevice* dev = d.device;

    auto textureOf = [&](Id id) -> nvrhi::ITexture* {
        std::lock_guard lock(d.mutex);
        auto* t = d.recorded<TextureRes>(id);
        return t ? t->texture.Get() : nullptr;
    };
    auto bufferOf = [&](Id id) -> nvrhi::IBuffer* {
        std::lock_guard lock(d.mutex);
        auto* b = d.recorded<BufferRes>(id);
        return b ? b->buffer.Get() : nullptr;
    };
    // A copy, taken under the lock: the game thread may dispose the structure while this thread records commands, and disposal moves the
    // AccelRes out of its slot (a pointer into the slot would then see a null `as`).
    auto accelOf = [&](Id id) -> std::shared_ptr<const AccelRes> {
        std::lock_guard lock(d.mutex);
        auto* a = d.recorded<AccelRes>(id);
        return a ? std::make_shared<const AccelRes>(*a) : nullptr;
    };
    auto missing = [&](const char* what, Id id) {
        d.commandErrors.fetch_add(1, std::memory_order_relaxed);
        log::warn(err::HANDLE_1, "gpu", "frame {}: {} references a disposed or unknown GPU object (id {}), command skipped", frame.frame, what, id);
    };
    auto failReadback = [&](uint64_t ticket, const char* allocation = nullptr) {
        if (allocation) {
            d.commandErrors.fetch_add(1, std::memory_order_relaxed);
            log::warn(err::GPU_7, "gpu", "frame {}: cannot allocate readback {} for ticket {}", frame.frame, allocation,
                      ticket);
        }
        ReadbackResult failed;
        failed.ticket = ticket;
        failed.failed = true;
        std::lock_guard lock(d.mutex);
        d.completedReadbacks.push_back(std::move(failed));
    };
    auto transition = [&](const std::vector<Id>& reads, const std::vector<Id>& writes) {
        for (Id id : reads) {
            if (nvrhi::ITexture* t = textureOf(id)) cmd->setTextureState(t, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
            else if (nvrhi::IBuffer* b = bufferOf(id)) cmd->setBufferState(b, nvrhi::ResourceStates::ShaderResource);
            else if (auto a = accelOf(id)) cmd->setAccelStructState(a->as, nvrhi::ResourceStates::AccelStructRead);
        }
        for (Id id : writes) {
            if (nvrhi::ITexture* t = textureOf(id)) cmd->setTextureState(t, nvrhi::AllSubresources, nvrhi::ResourceStates::UnorderedAccess);
            else if (nvrhi::IBuffer* b = bufferOf(id)) cmd->setBufferState(b, nvrhi::ResourceStates::UnorderedAccess);
        }
        cmd->commitBarriers();
    };

    const auto& pixel = d.desc.pixel;
    const Command* selected = nullptr;
    if (pixel.frame && pixel.frame == frame.frame) {
        if (pixel.command < frame.list.size())
            selected = &frame.list[pixel.command];
        else {
            std::lock_guard lock(d.mutex);
            d.pixel.sample.state = "command_out_of_range";
        }
    }
    for (const Command& command : frame.list) {
        if (&command == selected) {
            std::lock_guard lock(d.mutex);
            d.pixel.begin(pixel, d.recorded<TextureRes>(pixel.texture), d.device, cmd);
        }
      std::visit([&](const auto& c) {
        using T = std::decay_t<decltype(c)>;
        if constexpr (std::is_same_v<T, CmdDispatch> || std::is_same_v<T, CmdDraw>) {
            // Commands recorded directly by native callers bypass the script boundary.
            constexpr auto operation = std::is_same_v<T, CmdDraw> ? "draw" : "dispatch";
            if (auto r = validateParamBytes(c.params.size(), operation); !r) {
                d.commandErrors.fetch_add(1, std::memory_order_relaxed);
                log::warn(err::GPU_7, "gpu", "frame {}: {} Command skipped", frame.frame, r.error().message);
                return;
            }
        }
        if constexpr (std::is_same_v<T, CmdPassBegin>) {
            passBegin(cmd, c.name, c.timingKey);
        } else if constexpr (std::is_same_v<T, CmdWriteBuffer>) {
            if (nvrhi::IBuffer* b = bufferOf(c.buffer)) cmd->writeBuffer(b, c.data.data(), c.data.size(), c.offset);
            else missing("writeBuffer", c.buffer);
        } else if constexpr (std::is_same_v<T, CmdWriteTexture>) {
            if (nvrhi::ITexture* t = textureOf(c.texture)) {
                size_t rowPitch = c.rowPitch;
                if (rowPitch == 0) {   // 0 = tightly packed rows of this mip level
                    const nvrhi::TextureDesc& td = t->getDesc();
                    const nvrhi::FormatInfo& fi = nvrhi::getFormatInfo(td.format);
                    const uint32_t mipWidth = std::max(1u, td.width >> c.mip);
                    rowPitch = static_cast<size_t>((mipWidth + fi.blockSize - 1) / fi.blockSize) * fi.bytesPerBlock;
                }
                const nvrhi::TextureDesc& td = t->getDesc();
                const nvrhi::FormatInfo& fi = nvrhi::getFormatInfo(td.format);
                const size_t rows = (std::max(1u, td.height >> c.mip) + fi.blockSize - 1) / fi.blockSize;
                const size_t rowBytes = static_cast<size_t>((std::max(1u, td.width >> c.mip) + fi.blockSize - 1) / fi.blockSize) * fi.bytesPerBlock;
                const size_t slices = td.dimension == nvrhi::TextureDimension::Texture3D ? std::max(1u, td.depth >> c.mip) : 1u;
                const size_t needed = (slices * rows - 1) * rowPitch + rowBytes;
                if (rowPitch < rowBytes || c.data.size() < needed) {
                    log::warn(err::GPU_7, "gpu", "frame {}: writeTexture of mip {} needs {} bytes but got {}, upload skipped", frame.frame, c.mip,
                              needed, c.data.size());
                } else {
                    cmd->writeTexture(t, c.layer, c.mip, c.data.data(), rowPitch, rowPitch * rows);
                    if (!c.layer) {
                        std::lock_guard lock(d.mutex);
                        d.recorded<TextureRes>(c.texture)->lastWrite[c.mip] = version(command, "upload");
                    }
                }
            }
            else missing("writeTexture", c.texture);
        } else if constexpr (std::is_same_v<T, CmdClearTexture>) {
            if (nvrhi::ITexture* t = textureOf(c.texture)) {
                const nvrhi::FormatInfo& info = nvrhi::getFormatInfo(t->getDesc().format);
                ++recorded.textureClears;
                {
                    std::lock_guard lock(d.mutex);
                    auto& mips = d.recorded<TextureRes>(c.texture)->lastWrite;
                    std::fill(mips.begin(), mips.end(), version(command, "clear"));
                }
                if (info.hasDepth) {
                    cmd->clearDepthStencilTexture(t, nvrhi::AllSubresources, true, c.depth, false, 0);
                } else if (info.kind == nvrhi::FormatKind::Integer) {
                    cmd->clearTextureUInt(t, nvrhi::AllSubresources, static_cast<uint32_t>(c.color[0]));
                } else {
                    cmd->clearTextureFloat(t, nvrhi::AllSubresources, nvrhi::Color(c.color[0], c.color[1], c.color[2], c.color[3]));
                }
            } else {
                missing("clearTexture", c.texture);
            }
        } else if constexpr (std::is_same_v<T, CmdDispatch>) {
            nvrhi::ComputePipelineHandle pipeline;
            std::shared_ptr<const Presentation::Program> program;
            {
                std::lock_guard lock(d.mutex);
                if (auto* p = d.recorded<PipelineRes>(c.pipeline)) {
                    pipeline = p->computePipeline;
                    program = p->program;
                }
            }
            if (!pipeline) {
                missing("dispatch", c.pipeline);
                return;
            }
            transition(c.reads, c.writes);
            nvrhi::ComputeState state;
            state.pipeline = pipeline;
            state.bindings = {d.pushSet, d.resourceTable, d.samplerTable};
            nvrhi::IBuffer* indirectBuf = c.indirectBuffer ? bufferOf(c.indirectBuffer) : nullptr;
            if (c.indirectBuffer && !indirectBuf) return missing("dispatch indirect", c.indirectBuffer);
            if (indirectBuf) state.indirectParams = indirectBuf;
            cmd->setComputeState(state);
            setParams(cmd, c.params.data(), c.params.size());
            if (indirectBuf) {
                cmd->dispatchIndirect(static_cast<uint32_t>(c.indirectOffset));
            } else {
                cmd->dispatch(c.x, c.y, c.z);
            }
            ++recorded.dispatches;
            recordProgram(command, c, c.indirectBuffer ? "dispatch-indirect" : "dispatch", std::move(program));
        } else if constexpr (std::is_same_v<T, CmdDraw>) {
            nvrhi::GraphicsPipelineHandle gp;
            nvrhi::MeshletPipelineHandle mp;
            std::shared_ptr<const Presentation::Program> program;
            {
                std::lock_guard lock(d.mutex);
                if (auto* p = d.recorded<PipelineRes>(c.pipeline)) {
                    gp = p->graphicsPipeline;
                    mp = p->meshletPipeline;
                    program = p->program;
                }
            }
            if (!gp && !mp) {
                missing("draw", c.pipeline);
                return;
            }
            std::vector<nvrhi::ITexture*> colors;
            for (Id id : c.colorTargets) {
                nvrhi::ITexture* t = textureOf(id);
                if (!t) {
                    missing("draw target", id);
                    return;
                }
                colors.push_back(t);
            }
            nvrhi::ITexture* depth = c.depthTarget ? textureOf(c.depthTarget) : nullptr;
            if (c.depthTarget && !depth) return missing("draw depth", c.depthTarget);
            if (colors.empty() && !depth) return;
            nvrhi::IBuffer* instanceBuf = c.instanceBuffer ? bufferOf(c.instanceBuffer) : nullptr;
            nvrhi::IBuffer* indirectBuf = c.indirectBuffer ? bufferOf(c.indirectBuffer) : nullptr;
            if (c.instanceBuffer && !instanceBuf) return missing("draw instances", c.instanceBuffer);
            if (c.indirectBuffer && !indirectBuf) return missing("draw indirect", c.indirectBuffer);
            transition(c.reads, c.writes);
            nvrhi::IFramebuffer* fb = d.framebufferFor(c, colors, depth);
            if (c.clearColor) {
                for (nvrhi::ITexture* t : colors) {
                    // Integer targets take the first component as an unsigned value (all channels get it).
                    if (nvrhi::getFormatInfo(t->getDesc().format).kind == nvrhi::FormatKind::Integer) {
                        cmd->clearTextureUInt(t, nvrhi::AllSubresources, static_cast<uint32_t>(c.clearValue[0]));
                    } else {
                        cmd->clearTextureFloat(t, nvrhi::AllSubresources, nvrhi::Color(c.clearValue[0], c.clearValue[1], c.clearValue[2], c.clearValue[3]));
                    }
                }
            }
            if (c.clearDepth && depth) cmd->clearDepthStencilTexture(depth, nvrhi::AllSubresources, true, c.depthValue, false, 0);
            const nvrhi::TextureDesc& td = (colors.empty() ? depth : colors[0])->getDesc();
            nvrhi::ViewportState vp;
            vp.addViewportAndScissorRect(nvrhi::Viewport(static_cast<float>(td.width), static_cast<float>(td.height)));
            if (gp) {
                nvrhi::GraphicsState state;
                state.pipeline = gp;
                state.framebuffer = fb;
                state.viewport = vp;
                state.bindings = {d.pushSet, d.resourceTable, d.samplerTable};
                if (instanceBuf) state.addVertexBuffer(nvrhi::VertexBufferBinding{instanceBuf, 0, c.instanceBufferOffset});
                if (indirectBuf) state.indirectParams = indirectBuf;
                cmd->setGraphicsState(state);
                setParams(cmd, c.params.data(), c.params.size());
                if (indirectBuf) {
                    cmd->drawIndirect(static_cast<uint32_t>(c.indirectOffset), c.indirectCount);
                } else {
                    nvrhi::DrawArguments args;
                    args.vertexCount = c.vertexCount;
                    args.instanceCount = std::max(1u, c.instanceCount);
                    cmd->draw(args);
                }
            } else {
                nvrhi::MeshletState state;
                state.pipeline = mp;
                state.framebuffer = fb;
                state.viewport = vp;
                state.bindings = {d.pushSet, d.resourceTable, d.samplerTable};
                if (indirectBuf) state.indirectParams = indirectBuf;
                cmd->setMeshletState(state);
                setParams(cmd, c.params.data(), c.params.size());
                if (indirectBuf) {
                    cmd->dispatchMeshIndirect(static_cast<uint32_t>(c.indirectOffset), std::max(1u, c.indirectCount));
                } else {
                    cmd->dispatchMesh(c.groupsX, c.groupsY, c.groupsZ);
                }
            }
            ++recorded.draws;
            recordProgram(command, c, c.indirectBuffer ? "draw-indirect" : "draw", std::move(program));
        } else if constexpr (std::is_same_v<T, CmdBuildAccel>) {
            auto a = accelOf(c.as);
            if (!a) {
                missing("buildAccelStruct", c.as);
                return;
            }
            nvrhi::rt::AccelStructBuildFlags buildFlags = nvrhi::rt::AccelStructBuildFlags::PreferFastTrace;
            if (c.update) buildFlags = buildFlags | nvrhi::rt::AccelStructBuildFlags::PerformUpdate;
            if (!c.top) {
                const auto& tri = a->geometry.geometryData.triangles;
                cmd->setBufferState(tri.vertexBuffer, nvrhi::ResourceStates::AccelStructBuildInput);
                cmd->setBufferState(tri.indexBuffer, nvrhi::ResourceStates::AccelStructBuildInput);
                cmd->commitBarriers();
                cmd->buildBottomLevelAccelStruct(a->as, &a->geometry, 1, buildFlags);
            } else {
                std::vector<nvrhi::rt::InstanceDesc> instances;
                instances.reserve(c.ids.size());
                for (size_t i = 0; i < c.ids.size(); ++i) {
                    auto b = accelOf(c.blas[i]);
                    if (!b) return missing("acceleration structure instance", c.blas[i]);
                    nvrhi::rt::InstanceDesc inst;
                    std::memcpy(inst.transform, &c.transforms[i * 12], sizeof(float) * 12);
                    inst.instanceID = c.ids[i] & 0xffffffu;
                    inst.instanceMask = (c.flags[i] & 8u) ? 0x01 : 0x03;   // bit 0: every instance, bit 1: instances that cast shadows
                    inst.instanceContributionToHitGroupIndex = 0;
                    inst.flags = nvrhi::rt::InstanceFlags::None;
                    // Bit 0 clear: rays that carry the cull flag skip the back faces of this instance (DXR's default front face is clockwise in its left handed frame, which is the
                    // counter clockwise winding of the engine's meshes seen from outside); ray queries without that flag see both faces anyway.
                    if (c.flags[i] & 1u) inst.flags = inst.flags | nvrhi::rt::InstanceFlags::TriangleCullDisable;
                    if (c.flags[i] & 2u) inst.flags = inst.flags | nvrhi::rt::InstanceFlags::ForceOpaque;
                    if (c.flags[i] & 4u) inst.flags = inst.flags | nvrhi::rt::InstanceFlags::ForceNonOpaque;
                    inst.bottomLevelAS = b->as;
                    instances.push_back(inst);
                }
                cmd->buildTopLevelAccelStruct(a->as, instances.data(), instances.size(), buildFlags);
            }
        } else if constexpr (std::is_same_v<T, CmdCopyBuffer>) {
            nvrhi::IBuffer* src = bufferOf(c.src);
            nvrhi::IBuffer* dst = bufferOf(c.dst);
            if (src && dst) cmd->copyBuffer(dst, c.dstOffset, src, c.srcOffset, c.size);
            else missing("copyBuffer", src ? c.dst : c.src);
        } else if constexpr (std::is_same_v<T, CmdCopyTexture>) {
            nvrhi::ITexture* src = textureOf(c.src);
            nvrhi::ITexture* dst = textureOf(c.dst);
            if (src && dst && c.region) {
                nvrhi::TextureSlice from, to;
                from.x = c.srcX; from.y = c.srcY; from.z = 0; from.width = c.width; from.height = c.height; from.depth = 1; from.mipLevel = c.srcMip; from.arraySlice = 0;
                to.x = c.dstX; to.y = c.dstY; to.z = 0; to.width = c.width; to.height = c.height; to.depth = 1; to.mipLevel = c.dstMip; to.arraySlice = 0;
                cmd->copyTexture(dst, to, src, from);
                std::lock_guard lock(d.mutex);
                auto write = version(command, "region-copy");
                write->region = {c.dstX, c.dstY, c.width, c.height};
                input(*write, c.src, c.srcMip, false);
                auto* target = d.recorded<TextureRes>(c.dst);
                if (c.dstX || c.dstY || c.width != std::max(1u, target->desc.width >> c.dstMip) ||
                    c.height != std::max(1u, target->desc.height >> c.dstMip))
                    input(*write, c.dst, c.dstMip, false);
                target->lastWrite[c.dstMip] = std::move(write);
            } else if (src && dst) {
                // One slice resolves the entire depth of one mip of one array layer.
                const auto& desc = src->getDesc();
                for (uint32_t layer = 0; layer < desc.arraySize; ++layer) {
                    for (uint32_t mip = 0; mip < desc.mipLevels; ++mip) {
                        nvrhi::TextureSlice slice;
                        slice.arraySlice = layer;
                        slice.mipLevel = mip;
                        cmd->copyTexture(dst, slice, src, slice);
                    }
                }
                std::lock_guard lock(d.mutex);
                auto& target = d.recorded<TextureRes>(c.dst)->lastWrite;
                for (uint32_t mip = 0; mip < desc.mipLevels; ++mip) {
                    auto write = version(command, "copy");
                    input(*write, c.src, mip, false);
                    target[mip] = std::move(write);
                }
            } else
                missing("copyTexture", src ? c.dst : c.src);
        } else if constexpr (std::is_same_v<T, CmdReadBuffer>) {
            nvrhi::IBuffer* src = bufferOf(c.buffer);
            if (!src) {
                missing("readBuffer", c.buffer);
                return failReadback(c.ticket);
            }
            nvrhi::BufferHandle staging;
            {
                std::lock_guard lock(d.mutex);
                staging = d.readbackCache.take(c.size);
            }
            const bool allocate = !staging;
            if (allocate) {
                nvrhi::BufferDesc bd;
                bd.byteSize = c.size;
                bd.cpuAccess = nvrhi::CpuAccessMode::Read;
                bd.initialState = nvrhi::ResourceStates::CopyDest;
                bd.keepInitialState = true;
                bd.debugName = "readback";
                staging = dev->createBuffer(bd);
                if (!staging)
                    return failReadback(c.ticket, "buffer");
            }
            cmd->copyBuffer(staging, 0, src, c.offset, c.size);
            PendingReadback pr;
            pr.ticket = c.ticket;
            pr.frame = frame.frame;
            pr.buffer = std::move(staging);
            pr.rowBytes = c.size;
            pr.allocate = c.allocate;
            std::lock_guard lock(d.mutex);
            if (allocate)
                ++d.readbackCache.allocations;
            d.pendingReadbacks.push_back(std::move(pr));
        } else if constexpr (std::is_same_v<T, CmdReadTexture>) {
            nvrhi::ITexture* src = textureOf(c.texture);
            if (!src) {
                missing("readTexture", c.texture);
                return failReadback(c.ticket);
            }
            const nvrhi::TextureDesc& td = src->getDesc();
            nvrhi::TextureDesc sd = td;
            sd.isRenderTarget = false;
            sd.isUAV = false;
            sd.initialState = nvrhi::ResourceStates::CopyDest;
            sd.keepInitialState = true;
            nvrhi::StagingTextureHandle staging = dev->createStagingTexture(sd, nvrhi::CpuAccessMode::Read);
            if (!staging)
                return failReadback(c.ticket, "texture");
            cmd->copyTexture(staging, nvrhi::TextureSlice(), src, nvrhi::TextureSlice());
            PendingReadback pr;
            pr.ticket = c.ticket;
            pr.frame = frame.frame;
            pr.texture = staging;
            pr.width = td.width;
            pr.height = td.height;
            const auto& fi = nvrhi::getFormatInfo(td.format);
            pr.format = fi.name;
            pr.allocate = c.allocate;
            pr.rows = (td.height + fi.blockSize - 1) / fi.blockSize;
            pr.rowBytes = size_t((td.width + fi.blockSize - 1) / fi.blockSize) * fi.bytesPerBlock;
            std::lock_guard lock(d.mutex);
            d.pendingReadbacks.push_back(std::move(pr));
        } else if constexpr (std::is_same_v<T, CmdNative>) {
            auto& native = recorded.native.emplace_back();
            native.name = c.name;
            using State = NativeActivity::State;
            auto it = d.natives.find(c.name);
            if (it == d.natives.end()) {
                native.error = err::GPU_7.str();
                d.commandErrors.fetch_add(1, std::memory_order_relaxed);
                log::warn(err::GPU_7, "gpu", "frame {}: no native handler named '{}' is registered, command skipped", frame.frame, c.name);
                return;
            }
            NativeCall call;
            call.cmd = cmd;
            call.frame = frame.frame;
            call.values = &c.values;
            call.textureState = [&](size_t slot) -> std::shared_ptr<void>* {
                if (slot >= c.textures.size())
                    return nullptr;
                std::lock_guard lock(d.mutex);
                auto* texture = d.recorded<TextureRes>(c.textures[slot]);
                if (!texture)
                    return nullptr;
                // A game-thread dispose can move TextureRes while the handler is recording.
                if (!texture->nativeState)
                    texture->nativeState = std::make_unique<TextureRes::NativeState>();
                return &(*texture->nativeState)[c.name];
            };
            for (Id id : c.textures) {
                auto* texture = id ? textureOf(id) : nullptr;
                if (id && !texture) {
                    native.state = State::MissingTexture;
                    native.error = err::GPU_7.str();
                    return missing("native texture", id);
                }
                call.textures.push_back(texture);
            }
            std::vector<NativeProbe> probes;
            if (d.desc.nativeProbeLimit && d.desc.nativeProbeBytes) {
                call.observeOutput = [&](size_t slot) {
                    auto* texture = slot < call.textures.size() ? call.textures[slot] : nullptr;
                    if (!texture) {
                        ++native.unsupported;
                        return;
                    }
                    auto td = texture->getDesc();
                    const auto& fi = nvrhi::getFormatInfo(td.format);
                    if (td.dimension != nvrhi::TextureDimension::Texture2D || td.arraySize != 1 || td.mipLevels != 1 ||
                        td.sampleCount != 1 || fi.blockSize != 1 || !fi.bytesPerBlock || fi.hasDepth || fi.hasStencil) {
                        ++native.unsupported;
                        return;
                    }
                    const size_t rowBytes = size_t(td.width) * fi.bytesPerBlock;
                    const uint64_t bytes = ((rowBytes + 255) / 256) * 256 * td.height * 2;
                    if (d.probes.size() + probes.size() >= d.desc.nativeProbeLimit ||
                        bytes > d.desc.nativeProbeBytes - d.probeBytes) {
                        ++native.notSampled;
                        return;
                    }
                    d.probeBytes += bytes;
                    auto& p = probes.emplace_back();
                    p.sample = {c.name, fi.name, frame.frame, recorded.native.size() - 1, slot, c.textures[slot]};
                    p.rowBytes = rowBytes;
                    p.height = td.height;
                    td.isRenderTarget = td.isUAV = false;
                    td.initialState = nvrhi::ResourceStates::CopyDest;
                    td.keepInitialState = true;
                    p.before = dev->createStagingTexture(td, nvrhi::CpuAccessMode::Read);
                    p.after = dev->createStagingTexture(td, nvrhi::CpuAccessMode::Read);
                    if (!p.before || !p.after || !NativeProbe::snapshot(cmd, texture, p.before))
                        p.sample.state = "readback_failed";
                };
            }
            it->second(call);
            ++recorded.nativeCalls;
            switch (call.result.status) {
                case NativeResult::Status::Unknown:
                    native.state = State::Unknown;
                    break;
                case NativeResult::Status::ReturnedOk:
                    native.state = State::ReturnedOk;
                    break;
                case NativeResult::Status::Failed:
                    native.state = State::Failed;
                    native.error = call.result.error;
                    break;
            }
            // The handler recorded raw D3D12 commands behind NVRHI's back: its cached state is no longer valid.
            cmd->clearState();
            if (!probes.empty()) {
                for (auto& p : probes) {
                    if (call.result.status == NativeResult::Status::Failed)
                        p.sample.state = "callback_failed";
                    else if (p.sample.state == "pending" &&
                             !NativeProbe::snapshot(cmd, call.textures[p.sample.slot], p.after))
                        p.sample.state = "readback_failed";
                }
                std::lock_guard lock(d.mutex);
                for (auto& p : probes) d.probes.push_back(std::move(p));
            }
            std::lock_guard lock(d.mutex);
            const auto& result = call.result;
            const bool ok = result.status == NativeResult::Status::ReturnedOk;
            std::shared_ptr<TextureWrite> output;
            if (ok && !result.outputs.empty()) {
                output = version(command, "native-output");
                output->entry = c.name;
                for (size_t slot : result.inputs) {
                    if (slot < c.textures.size())
                        input(*output, c.textures[slot]);
                    else
                        output->truncated = true;
                }
            }
            for (Id id : c.textures) {
                auto* t = d.recorded<TextureRes>(id);
                if (!t)
                    continue;
                auto matches = [&](size_t slot) { return slot < c.textures.size() && c.textures[slot] == id; };
                if (output && std::any_of(result.outputs.begin(), result.outputs.end(), matches)) {
                    // Native callbacks name output textures, not individual mip levels.
                    std::fill(t->lastWrite.begin(), t->lastWrite.end(), output);
                    output->truncated |= t->lastWrite.size() > 1;
                } else if (!ok || !std::any_of(result.inputs.begin(), result.inputs.end(), matches)) {
                    auto unknown =
                        version(command, result.status == NativeResult::Status::Failed ? "native-failed-unknown-write"
                                                                                       : "native-access-unknown-role");
                    unknown->entry = c.name;
                    std::fill(t->lastWrite.begin(), t->lastWrite.end(), unknown);
                }
            }
        } else if constexpr (std::is_same_v<T, CmdPresent>) {
            nvrhi::ITexture* src = textureOf(c.texture);
            if (!src) {
                ++recorded.rejectedBlits;
                missing("present", c.texture);
                return;
            }
            const bool toHdr = src->getDesc().format == nvrhi::Format::RGBA16_FLOAT;
            nvrhi::ITexture* colorTarget = toHdr ? hdrTarget : sdrTarget;
            if (!colorTarget) {
                std::lock_guard lock(d.mutex);
                ++recorded.rejectedBlits;
                ++d.presentation.skippedNoTarget;
                return;
            }
            nvrhi::FramebufferHandle& blitFb = toHdr ? d.blitFramebufferHdr : d.blitFramebuffer;
            nvrhi::ITexture*& blitFbTarget = toHdr ? d.blitFramebufferHdrTarget : d.blitFramebufferTarget;
            cmd->setTextureState(src, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
            cmd->commitBarriers();
            uint32_t srvIndex = kInvalidIndex;
            {
                std::lock_guard lock(d.mutex);
                if (auto* t = d.recorded<TextureRes>(c.texture)) srvIndex = t->srv;
            }
            if (srvIndex == kInvalidIndex) {
                d.commandErrors.fetch_add(1, std::memory_order_relaxed);
                ++recorded.rejectedBlits;
                log::warn(err::GPU_7, "gpu", "frame {}: present(texture) needs the Sampled usage bit, command skipped", frame.frame);
                return;
            }
            if (blitFbTarget != colorTarget) {
                nvrhi::FramebufferDesc fd;
                fd.addColorAttachment(colorTarget);
                blitFb = dev->createFramebuffer(fd);
                blitFbTarget = colorTarget;
            }
            nvrhi::GraphicsState state;
            state.pipeline = toHdr ? (colorTarget->getDesc().format == nvrhi::Format::R10G10B10A2_UNORM ? d.blitPipelineHdr10 : d.blitPipelineHdr) : d.blitPipeline;
            state.framebuffer = blitFb;
            const nvrhi::TextureDesc& ct = colorTarget->getDesc();
            state.viewport.addViewportAndScissorRect(nvrhi::Viewport(static_cast<float>(ct.width), static_cast<float>(ct.height)));
            state.bindings = {d.pushSet, d.resourceTable, d.samplerTable};
            cmd->setGraphicsState(state);
            uint32_t params[4] = {d.resourceBase + srvIndex, 0, d.samplerBase + d.blitSamplerIndex, 0};
            static_assert(sizeof(params) <= kMaxParamBytes);
            setParams(cmd, params, sizeof(params));
            nvrhi::DrawArguments args;
            args.vertexCount = 3;
            cmd->draw(args);
            if (toHdr)
                ++recorded.hdrBlits;
            else
                ++recorded.sdrBlits;
            const auto& source = src->getDesc();
            std::lock_guard lock(d.mutex);
            auto& blit = toHdr ? d.presentation.hdr : d.presentation.sdr;
            ++blit.count;
            blit.frame = frame.frame;
            blit.width = source.width;
            blit.height = source.height;
            blit.targetWidth = ct.width;
            blit.targetHeight = ct.height;
            blit.sourceName.clear();
            blit.programs = programs;
            blit.producers.clear();
            blit.truncated = false;
            traceBlit(blit, c.texture, *d.recorded<TextureRes>(c.texture));
        }
      }, command);
      if (&command == selected) {
          std::lock_guard lock(d.mutex);
          d.pixel.end(pixel, d.recorded<TextureRes>(pixel.texture), cmd);
      }
    }
}

void Gpu::registerNative(const std::string& name, NativeHandler handler) {
    std::lock_guard lock(impl_->mutex);
    impl_->natives[name] = std::move(handler);
}

void Gpu::registerService(const std::string& name, ServiceHandler handler) {
    std::lock_guard lock(impl_->mutex);
    impl_->services[name] = std::move(handler);
}

Result<std::string> Gpu::callService(const std::string& name, const std::string& requestJson) {
    if (name == "gpu.shaders") {
        nlohmann::json result = {{"pipelines", nlohmann::json::array()}};
        auto& rows = result["pipelines"];
        std::lock_guard lock(impl_->mutex);
        for (size_t i = 0; i < impl_->slots.size(); ++i) {
            const auto& slot = impl_->slots[i];
            const auto* p = slot.alive ? std::get_if<PipelineRes>(&slot.value) : nullptr;
            if (!p)
                continue;
            nlohmann::json files;
            if (p->program && !p->program->sources.empty())
                files = p->program->sources;
            rows.push_back({{"id", makeId(static_cast<uint32_t>(i), slot.generation)},
                            {"name", p->isGraphics ? p->graphics.name : p->compute.name},
                            {"file", p->isGraphics ? p->graphics.file : p->compute.file},
                            {"defines", p->isGraphics ? p->graphics.defines : p->compute.defines},
                            {"version", p->version},
                            {"origin", impl_->desc.packagedShaders ? "package" : p->origin},
                            {"sources", std::move(files)}});
        }
        return result.dump();
    }
    if (name == "gpu.resources") {
        std::lock_guard lock(impl_->mutex);
        const auto& cache = impl_->readbackCache;
        return std::format(
            "{{\"cachedFramebuffers\":{},\"pendingRetirements\":{},\"idleReadbackBuffers\":{},\"idleReadbackBytes\":{},"
            "\"readbackBytes\":{},\"directReadbackBytes\":{},"
            "\"readbackReuses\":{},\"readbackAllocations\":{},\"readbackCacheLimitBytes\":{},"
            "\"readbackCacheLimitBuffers\":{},\"readbackIdleFrames\":{}}}",
            impl_->cachedFramebuffers.load(std::memory_order_relaxed), impl_->retired.size(), cache.idle.size(),
            cache.bytes, cache.deliveredBytes, cache.directBytes, cache.reuses, cache.allocations, cache.maxBytes,
            cache.maxBuffers, cache.idleFrames);
    }
    if (name == "gpu.timing.allocate") {
        // Process-wide, including replacement GPU objects and script contexts. The id is opaque to callers.
        static std::mutex allocatorMutex;
        static uint64_t counter = 0;
        std::lock_guard lock(allocatorMutex);
        if (counter == UINT64_MAX) return makeError(err::GPU_7, "GPU timing identity space exhausted");
        return std::format("{{\"id\":\"{}\"}}", ++counter);
    }
    if (name == "gpu.timing") {
        // Built in: the GPU time of the most recent completely measured finished frame.
        FrameTimings timings;
        if (!latestFrameTimings(timings)) return std::string("{\"frame\":0,\"gpuMs\":-1,\"resolveMs\":-1}");
        // Compatibility aggregate over all marker intervals named resolve. This is not graph attribution.
        double resolveMs = -1.0;
        for (const PassTiming& pass : timings.passes)
            if (pass.name == "resolve") resolveMs = (resolveMs < 0.0 ? 0.0 : resolveMs) + pass.ms;
        return std::format("{{\"frame\":{},\"gpuMs\":{:.4f},\"resolveMs\":{:.4f}}}", timings.frame, timings.totalMs, resolveMs);
    }
    ServiceHandler handler;
    {
        std::lock_guard lock(impl_->mutex);
        auto it = impl_->services.find(name);
        if (it == impl_->services.end()) return makeError(err::GPU_7, "no native service named '" + name + "' is registered");
        handler = it->second;
    }
    return handler(requestJson);
}

void Gpu::beginFramePasses(uint64_t frame) {
    Impl& d = *impl_;
    d.passTimerSlot = frame % rhi::kTimerSlots;
    d.passTimersUsed[d.passTimerSlot] = 0;
    d.passTimersIncomplete[d.passTimerSlot] = false;
    d.passTimerFrame[d.passTimerSlot] = frame;
    d.activePass = SIZE_MAX;
}

void Gpu::passEnd(nvrhi::ICommandList* cmd, size_t next) {
    Impl& d = *impl_;
    if (d.activePass != SIZE_MAX && d.activePass != next) cmd->endTimerQuery(d.passTimers[d.passTimerSlot][d.activePass].query);
    d.activePass = SIZE_MAX;
}

void Gpu::passBegin(nvrhi::ICommandList* cmd, const std::string& name, const std::string& timingKey) {
    Impl& d = *impl_;
    auto& timers = d.passTimers[d.passTimerSlot];
    if (d.passTimersIncomplete[d.passTimerSlot]) return;
    size_t n = d.passTimersUsed[d.passTimerSlot];
    if (n == timers.size()) {
        // A large graph must not consume the other slots' capacity, even on its first frame.
        nvrhi::TimerQueryHandle query;
        if (n < rhi::kPassTimersPerSlot) query = d.device->createTimerQuery();
        if (!query) {
            passEnd(cmd);
            d.passTimersIncomplete[d.passTimerSlot] = true;
            log::warn(err::GPU_7, "gpu", "frame {}: timer query pool exhausted after {} passes; per-pass timing unavailable, GPU commands continue unchanged", d.passTimerFrame[d.passTimerSlot], n);
            return;
        }
        timers.push_back({{}, {}, std::move(query)});
    }
    ++d.passTimersUsed[d.passTimerSlot];
    timers[n].name = name;
    timers[n].timingKey = timingKey;
    d.device->resetTimerQuery(timers[n].query);
    // The new pass starts before the previous one ends: the two timestamps are back to back, so the pass times add up
    // to the frame time instead of leaving the gap that two separate begin/end pairs would.
    cmd->beginTimerQuery(timers[n].query);
    passEnd(cmd, n);
    d.activePass = n;
}

}  // namespace nova::gpu
