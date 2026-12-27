#pragma once

// L1 GPU layer: resources, Slang pipelines, bindless descriptors and a per-frame command
// stream. The game thread (scripts) creates resources and records commands; the render thread executes them.
//
// Bindless model: every buffer and texture gets descriptor slots in one shader-visible table, every sampler one in the
// sampler table. Shaders reach them through `DescriptorHandle<T>` fields of a parameter block of at most kMaxParamBytes
// bytes, which is passed as root constants. Anything larger lives in buffers addressed by handle.

#include <nvrhi/nvrhi.h>

#include <array>
#include <atomic>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <functional>
#include <initializer_list>
#include <map>
#include <memory>
#include <mutex>
#include <span>
#include <string>
#include <string_view>
#include <unordered_map>
#include <variant>
#include <vector>

#include "nova/core/handle.h"
#include "nova/core/result.h"
#include "nova/gpu/shader_compiler.h"
#include "nova/rhi/device.h"

namespace nova::gpu {

/// Opaque resource id handed to scripts: low 32 bits slot + 1, high 32 bits generation (fits a JS number).
using Id = uint64_t;

constexpr uint32_t kInvalidIndex = 0xffffffffu;
constexpr uint32_t kMaxParamBytes = 128;
static_assert(kMaxParamBytes % sizeof(uint32_t) == 0);
constexpr std::string_view kParamAdvice =
    "Move arrays or matrices to a GpuBuffer (BufferUsage.Storage | BufferUsage.CopyDst, stride in bytes). "
    "Upload with write() and pass the buffer to a DescriptorHandle<StructuredBuffer<T>> field in b0.";
Result<void> validateParamBytes(size_t bytes, std::string_view operation);
Result<void> validateParamLayout(const CompiledProgram& program, const std::filesystem::path& file);

namespace BufferUsage {
enum : uint32_t {
    Storage = 1,  // Read and written by shaders through a bindless handle.
    Vertex = 2,
    Index = 4,
    Indirect = 8,
    CopySrc = 16,     // Can be the source of a copy or readback.
    CopyDst = 32,     // Can be the destination of a copy or upload.
    AccelInput = 64,  // Vertex or index data of a ray tracing BLAS.
    Streaming = 128,  // DirectStorage destination for the virtualized geometry page pool.
};
}
namespace TextureUsage {
enum : uint32_t {
    Sampled = 1,  // Sampled by shaders (SRV).
    Storage = 2,  // Written by compute shaders (UAV).
    RenderTarget = 4,
    DepthStencil = 8,
    CopySrc = 16,
    CopyDst = 32,
    Streaming = 64,  // DirectStorage destination. Rests in COMMON between command lists.
};
}

// @struct
struct BufferDesc {
    uint64_t size = 0;      // bytes
    uint32_t usage = 0;     // BufferUsage bits
    uint32_t stride = 0;    // bytes per element for StructuredBuffer<T>; 0 = raw ByteAddressBuffer
    std::string name;
};

// @struct
struct TextureDesc {
    uint32_t width = 1;       // texels
    uint32_t height = 1;      // texels
    uint32_t depth = 1;       // texels, > 1 makes a 3D texture
    uint32_t arrayLayers = 1;  // number of 2D array layers, must be 1 for a 3D texture
    uint32_t mipLevels = 1;    // mip count including the full resolution level
    std::string format = "rgba8unorm";
    uint32_t usage = TextureUsage::Sampled;  // TextureUsage bits, defaults to Sampled
    std::string name;
    bool srgbView = false;  // additional hardware sRGB-decoding SRV on sampled rgba8unorm, including UAV sources
};

// @struct
struct SamplerDesc {
    std::string filter = "linear";
    std::string address = "clamp";
    std::string minFilter;  // empty inherits filter
    std::string magFilter;
    std::string mipFilter;
    std::string addressU;  // empty inherits address
    std::string addressV;
    std::string addressW;
    float maxAnisotropy = 1.0f;
    std::string name;
};

// @struct
struct ComputePipelineDesc {
    std::string file;               // path relative to the project's shaders/ directory (or absolute)
    std::string entry = "main";
    std::string name;
    std::vector<std::string> defines;  // preprocessor macros: "NAME" or "NAME=value"
};

// @struct
struct GraphicsPipelineDesc {
    std::string file;
    std::string vertexEntry;        // vertex path: draw(vertexCount)
    std::string meshEntry;          // mesh path: dispatchMesh(x, y, z); exclusive with vertexEntry
    std::string amplificationEntry;
    std::string pixelEntry;
    std::vector<std::string> colorFormats = {"rgba8unorm"};
    std::string depthFormat;        // empty = no depth target
    std::string cull = "back";
    std::string blend = "none";
    bool depthTest = false;
    bool depthWrite = false;
    std::string depthCompare = "less";
    bool instanceInput = false;     // vertex path: one per-instance uint32 input (`uint instance : INSTANCE`) read from DrawArgs.instanceBuffer
    std::string name;
    std::vector<std::string> defines;  // same compile-time macro syntax as compute, for every stage
};

/// Ray tracing acceleration structure (DXR 1.1 inline ray queries from compute shaders). A BLAS holds one triangle mesh read from a
/// vertex buffer (float3 position first in every vertex) and a uint32 index buffer, both created with BufferUsage.AccelInput; a TLAS
/// holds instances of BLASes. The shader reaches a TLAS through `srvIndex` (`RaytracingAccelerationStructure t = ResourceDescriptorHeap[i]`).
// @struct
struct AccelStructDesc {
    std::string kind = "blas";   // "blas" | "tlas"
    uint64_t vertexBuffer = 0;   // blas
    uint64_t vertexOffset = 0;   // bytes
    uint32_t vertexCount = 0;
    uint32_t vertexStride = 0;   // bytes
    uint64_t indexBuffer = 0;    // blas: uint32 indices
    uint64_t indexOffset = 0;    // bytes
    uint32_t indexCount = 0;
    bool opaque = true;          // blas: any hit shading is never needed (alpha tested geometry sets this to false)
    uint32_t maxInstances = 0;   // tlas
    bool allowUpdate = false;    // the structure can be refitted in place by a later build with `update` (deforming meshes, moving instances)
    std::string name;
};

/// Instances of a TLAS build: `transforms` holds 12 floats per instance (3x4 row-major object to world), `blas` the BLAS ids; `ids`
/// the value `CommittedInstanceID()` returns, `flags` bit 0 = no triangle culling and bit 1 = force opaque, bit 2 = force non-opaque.
// @struct
struct TlasBuildArgs {
    uint64_t tlas = 0;
    std::vector<float> transforms;
    std::vector<uint64_t> blas;
    std::vector<uint32_t> ids;
    std::vector<uint32_t> flags;
    bool update = false;         // refit the structure built before instead of building it from scratch (needs allowUpdate; a TLAS keeps its instance count)
};

// @struct
struct ResourceInfo {
    uint64_t id = 0;     // opaque object id; stale ids are rejected
    uint32_t srvIndex = kInvalidIndex;  // heap index for ResourceDescriptorHeap
    uint32_t uavIndex = kInvalidIndex;
    uint32_t srgbIndex = kInvalidIndex;  // additional sRGB view, only for TextureDesc.srgbView
};

// @struct
struct PipelineInfo {
    uint64_t id = 0;     // opaque object id; stale ids are rejected
    std::string layoutJson;                           // parameter block layout
    std::array<uint32_t, 3> threadGroup = {1, 1, 1};  // compute only: threads per group
};

// ---- per-frame command stream ----------------------------------------------------------------------------------

struct CmdWriteBuffer { Id buffer; uint64_t offset; std::vector<uint8_t> data; };
struct CmdWriteTexture { Id texture; uint32_t mip; uint32_t layer; uint32_t rowPitch; std::vector<uint8_t> data; };
struct CmdClearTexture { Id texture; float color[4]; float depth; };
struct CmdDispatch {
    Id pipeline; std::vector<uint8_t> params; uint32_t x, y, z;
    std::vector<Id> reads, writes;  // resources the shader touches through bindless handles (for barriers)
    Id indirectBuffer = 0;          // when set, the group counts are read (3 x uint32) from this buffer at indirectOffset
    uint64_t indirectOffset = 0;
};
struct CmdDraw {
    Id pipeline; std::vector<uint8_t> params;
    std::vector<Id> colorTargets; Id depthTarget;
    uint32_t vertexCount; uint32_t instanceCount;
    uint32_t groupsX, groupsY, groupsZ;  // mesh path
    Id instanceBuffer = 0;               // per-instance uint32 input (pipelines with instanceInput)
    uint64_t instanceBufferOffset = 0;
    Id indirectBuffer = 0;               // DrawArguments records; when set, `indirectCount` draws are executed from it
    uint64_t indirectOffset = 0;
    uint32_t indirectCount = 0;
    bool clearColor; float clearValue[4]; bool clearDepth; float depthValue;
    std::vector<Id> reads, writes;
};
struct CmdCopyBuffer { Id src; Id dst; uint64_t srcOffset; uint64_t dstOffset; uint64_t size; };
/// Copies the whole texture, or (`region`) the `width` x `height` texels at (srcX, srcY) of mip `srcMip` to (dstX, dstY) of mip `dstMip` (block aligned for BC formats).
struct CmdCopyTexture { Id src; Id dst; bool region = false; uint32_t srcX = 0, srcY = 0, dstX = 0, dstY = 0, width = 0, height = 0, srcMip = 0, dstMip = 0; };
// Called on completion with the exact footprint. Each allocation must be private until pollReadbacks.
using ReadbackAllocator = std::function<std::shared_ptr<uint8_t[]>(size_t)>;
struct CmdReadBuffer {
    Id buffer;
    uint64_t offset;
    uint64_t size;
    uint64_t ticket;
    ReadbackAllocator allocate = {};
};
struct CmdReadTexture {
    Id texture;
    uint64_t ticket;
    ReadbackAllocator allocate = {};
};
struct CmdBuildAccel { Id as; bool top = false; bool update = false; std::vector<float> transforms; std::vector<Id> blas; std::vector<uint32_t> ids, flags; };
struct CmdPresent { Id texture; };
/// Runs a native handler registered by the application (Streamline, other vendor SDKs) at this point of the frame. `textures` are
/// resolved to the NVRHI textures of the ids (null for 0 or stale ids); `values` is handler specific.
struct CmdNative { std::string name; std::vector<Id> textures; std::vector<double> values; };
/// Starts a named pass: the GPU time up to the next CmdPassBegin (or the end of the frame) is attributed to it.
struct CmdPassBegin { std::string name; std::string timingKey; };

using Command = std::variant<CmdWriteBuffer, CmdWriteTexture, CmdClearTexture, CmdDispatch, CmdDraw, CmdCopyBuffer, CmdCopyTexture,
                             CmdReadBuffer, CmdReadTexture, CmdPresent, CmdPassBegin, CmdNative, CmdBuildAccel>;

/// GPU time of one named pass of a finished frame.
struct PassTiming {
    std::string name;
    double ms = 0.0;
    std::string timingKey;
};

/// Pass times and the whole-frame GPU time of the same frame.
struct FrameTimings {
    uint64_t frame = 0;
    double totalMs = 0.0;
    std::vector<PassTiming> passes;
};

struct FrameCommands {
    std::vector<Command> list;
    uint64_t frame = 0;
};

struct ReadbackBytes {
    std::shared_ptr<uint8_t[]> memory;
    size_t length = 0;
    std::span<const uint8_t> view() const { return {memory.get(), length}; }
};

// @struct
struct ReadbackResult {
    uint64_t ticket = 0;
    ReadbackBytes data;
    uint32_t width = 0;      // textures only, texels
    uint32_t height = 0;     // textures only, texels
    uint32_t rowPitch = 0;   // textures only, bytes between rows of texels or compressed blocks
    std::string format;      // textures only
    bool failed = false;
};

// @struct
struct DrawArgs {
    uint64_t pipeline = 0;
    std::vector<uint64_t> colorTargets;
    uint64_t depthTarget = 0;
    uint32_t vertexCount = 0;
    uint32_t instanceCount = 1;
    uint32_t groupsX = 1;     // mesh path
    uint32_t groupsY = 1;     // mesh path
    uint32_t groupsZ = 1;     // mesh path
    uint64_t instanceBuffer = 0;
    uint64_t instanceBufferOffset = 0;
    uint64_t indirectBuffer = 0;
    uint64_t indirectOffset = 0;
    uint32_t indirectCount = 0;
    bool clearColor = false;
    std::vector<float> clearValue;
    bool clearDepth = false;
    float depthValue = 1.0f;
    std::vector<uint64_t> reads;
    std::vector<uint64_t> writes;
};

/// Optional callback evidence, not a fence or a display confirmation. Slot numbers refer to the call's textures.
struct NativeResult {
    enum class Status { Unknown, ReturnedOk, Failed };
    Status status = Status::Unknown;
    std::string error;
    std::vector<size_t> outputs, inputs;
};

/// Arguments of a native handler call (render thread).
struct NativeCall {
    nvrhi::ICommandList* cmd = nullptr;
    uint64_t frame = 0;
    std::vector<nvrhi::ITexture*> textures;
    const std::vector<double>* values = nullptr;
    mutable NativeResult result;
    /// Call before recording GPU work. This declares intent, not success or a change in content.
    void declareOutputs(std::initializer_list<size_t> slots) const {
        if (observeOutput)
            for (size_t slot : slots) observeOutput(slot);
    }
    std::function<void(size_t)> observeOutput;
    /// Per-handler state owned by a texture until its final recorded use retires. Render thread only.
    /// The returned slot is borrowed for this call. Destructors must not reenter Gpu.
    std::function<std::shared_ptr<void>*(size_t)> textureState;
};
using NativeHandler = std::function<void(const NativeCall&)>;
/// Synchronous request from scripts (game thread): JSON in, JSON out.
using ServiceHandler = std::function<std::string(const std::string& requestJson)>;

// @struct
struct NativeArgs {
    std::string name;
    std::vector<uint64_t> textures;
    std::vector<double> values;
};

// @struct
struct VideoMemory {
    double usageMB = 0;    // video memory this process uses
    double budgetMB = 0;   // video memory the OS currently allows this process to use
    double totalMB = 0;    // dedicated memory of the adapter
};

struct PixelRequest {
    uint64_t frame = 0, command = 0;
    Id texture = 0;
    uint32_t mip = 0, x = 0, y = 0;
};

struct GpuDesc {
    rhi::Device* device = nullptr;
    std::filesystem::path shaderDir;     // project shaders/ directory (relative shader paths resolve here)
    std::filesystem::path engineShaderDir;  // engine shaders (Slang modules and the built-in blit)
    /// Compiled shaders and the list of created pipelines are cached here (usually <project>/.nova/shadercache); empty disables the cache.
    std::filesystem::path shaderCacheDir;
    /// Optional second-level cache for programs sourced exclusively from engineShaderDir. No project manifest.
    std::filesystem::path engineShaderCacheDir;
    /// A packaged game: shaders and the pipeline list come from the game archive (`shadercache/`), no Slang compiler is loaded, and the pipelines of the
    /// list are built on a background thread at start.
    bool packagedShaders = false;
    /// Per-run limits for native output comparisons (both copies, aligned row pitches). Zero disables probing.
    uint32_t nativeProbeLimit = 0;
    uint64_t nativeProbeBytes = 0;
    PixelRequest pixel;  // optional single texel comparison, frame 0 disables it
};

class Gpu {
public:
    static Result<std::unique_ptr<Gpu>> create(const GpuDesc& desc);
    ~Gpu();
    Gpu(const Gpu&) = delete;
    Gpu& operator=(const Gpu&) = delete;

    // ---- game thread: resources -------------------------------------------------------------------------------
    Result<ResourceInfo> createBuffer(const BufferDesc& desc);
    Result<ResourceInfo> createTexture(const TextureDesc& desc);
    Result<ResourceInfo> createSampler(const SamplerDesc& desc);
    /// Validate the complete subresource layout before recording a whole-texture copy.
    Result<void> validateTextureCopy(Id source, Id destination) const;
    /// Checks a queued texture upload's mip/layer, row pitch and whole volume byte range.
    Result<void> validateTextureUpload(Id texture, uint32_t mip, uint32_t layer, uint32_t rowPitch, size_t byteCount) const;
    /// True when the device can build acceleration structures and run ray queries.
    bool rayTracingSupported() const;
    /// Creates a BLAS (built by the next buildAccelStruct) or a TLAS; `srvIndex` of the result is its descriptor heap index.
    Result<ResourceInfo> createAccelStruct(const AccelStructDesc& desc);
    Result<PipelineInfo> createComputePipeline(const ComputePipelineDesc& desc);
    Result<PipelineInfo> createGraphicsPipeline(const GraphicsPipelineDesc& desc);
    /// Schedules destruction; the slot is reused only after the GPU finished every frame that could use it.
    /// Current parameter layout and thread group size of a pipeline (they change when its shader is hot reloaded).
    Result<PipelineInfo> pipelineInfo(Id id);
    /// Counts successful shader hot reloads of the pipeline; 0 when the id is stale.
    uint32_t pipelineVersion(Id id);
    Result<void> destroy(Id id);
    bool valid(Id id) const;
    /// The RHI device the layer was created with (adapter queries).
    rhi::Device* rhiDevice() const;
    /// Allocated bytes of a live buffer, or zero for an invalid id.
    uint64_t bufferBytes(Id id) const;
    /// The ID3D12Resource of a buffer (nullptr when the id is unknown). Buffers created with BufferUsage::Streaming rest in the COMMON state between
    /// command lists, so DirectStorage can write them.
    void* nativeBuffer(Id id) const;
    /// The ID3D12Resource of a texture, or null when the id is not a live texture.
    void* nativeTexture(Id id) const;
    /// Marks a resource as surviving script hot reloads (see beginGeneration).
    Result<void> setPersistent(Id id, bool persistent);

    /// Hot reload support: resources created after this call belong to the new generation.
    uint32_t beginGeneration();
    /// Destroys every non-persistent resource created before `generation`.
    void releaseBefore(uint32_t generation);
    uint32_t generation() const { return generation_.load(); }

    // ---- game thread: commands ---------------------------------------------------------------------------------
    /// Appends a command to the frame being recorded. Returns the ticket for readback commands, 0 otherwise.
    uint64_t record(Command command);
    /// Takes everything recorded since the last call; the frame number tags retired resources.
    std::shared_ptr<FrameCommands> takeFrame(uint64_t frame);
    /// Immediately trim idle readback buffers and return the previous device-wide byte limit.
    uint64_t setReadbackCacheLimit(uint64_t bytes);
    /// Readbacks that finished since the last call.
    std::vector<ReadbackResult> pollReadbacks();

    // ---- native extensions (the application registers them before the first frame) ---------------------------------------------
    /// Registers a handler that a script can call with CmdNative. The command list state is invalidated after every call.
    void registerNative(const std::string& name, NativeHandler handler);
    /// Registers a synchronous service scripts reach through native.gpuService.
    void registerService(const std::string& name, ServiceHandler handler);
    /// Calls a service; fails with GPU_7 when no service has that name.
    Result<std::string> callService(const std::string& name, const std::string& requestJson);

    // ---- shader hot reload (game thread) -----------------------------------------------------------------------
    struct ReloadStats {
        uint64_t matched = 0, installed = 0, failed = 0;
    };
    ReloadStats shadersChanged(const std::vector<std::filesystem::path>& files);
    /// Recompiles every pipeline (ctl reload shaders).
    ReloadStats reloadAllShaders();

    // ---- render thread -----------------------------------------------------------------------------------------
    struct NativeSample {
        std::string name, format;
        uint64_t frame, callIndex;
        size_t slot;
        Id texture;
        std::string state = "pending";
    };
    /// Call after the last submission. Waits for idle only if there are outstanding comparisons.
    void finishNativeProbes();
    std::vector<NativeSample> nativeSamples() const;
    struct PixelSample {
        std::string state = "frame_not_reached";
        std::string name, format, operation, shader, entry;
        uint32_t width = 0, height = 0, version = 0;
        std::vector<uint8_t> before, after;
    };
    PixelSample pixelSample() const;
    struct NativeActivity {
        std::string name;
        enum class State { MissingHandler, MissingTexture, Unknown, ReturnedOk, Failed };
        State state = State::MissingHandler;
        uint64_t unsupported = 0, notSampled = 0;
        std::string error;
    };
    /// Commands actually recorded for one packet, excluding the engine clear and the blit triangle itself.
    struct FrameActivity {
        uint64_t draws = 0, dispatches = 0, textureClears = 0, nativeCalls = 0;
        std::vector<NativeActivity> native;
        uint64_t sdrBlits = 0, hdrBlits = 0, rejectedBlits = 0;
    };
    /// Records every command of the frame into `cmd` (which is open). `colorTarget` receives CmdPresent of 8-bit textures, `hdrTarget` (rgba16f, optional) that of rgba16float textures.
    void execute(const FrameCommands& frame, nvrhi::ICommandList* cmd, nvrhi::ITexture* colorTarget,
                 nvrhi::ITexture* hdrTarget = nullptr, FrameActivity* activity = nullptr);
    /// Per-pass GPU timing: call beginFramePasses once per frame before the first passBegin; passBegin ends the
    /// previous pass and starts timing `name`; passEnd ends the last one. execute() also starts a pass per CmdPassBegin.
    /// Exhaustion invalidates the full frame's pass timings and logs a warning, without changing GPU commands.
    void beginFramePasses(uint64_t frame);
    void passBegin(nvrhi::ICommandList* cmd, const std::string& name, const std::string& timingKey = {});
    void passEnd(nvrhi::ICommandList* cmd, size_t next = SIZE_MAX);
    /// Call after waiting for the fence of frame `completedFrame`: frees retired resources and finishes readbacks.
    void frameCompleted(uint64_t completedFrame);
    /// Waits for the GPU and releases everything (before the device shuts down).
    void shutdown();

    /// Per-pass GPU times of the most recent frame that finished (updated by frameCompleted).
    std::vector<PassTiming> passTimings() const;
    /// Cumulative command execution failures detected by the engine, independent of the graphics debug layer.
    uint64_t commandErrorCount() const;
    /// Render-thread blits recorded by present(), not proof of image content or OS display.
    struct Presentation {
        static constexpr size_t maxTraceSteps = 12, retainedWrites = 4096;
        struct Program {
            std::string shader, entry;
            uint32_t version = 0;
            std::vector<std::string> sources, defines;
            bool depthTest = false, depthWrite = false, blend = false;
        };
        struct ProgramUse {
            Id pipeline;
            std::shared_ptr<const Program> program;
            size_t commands = 0;
        };
        struct TextureStep {
            Id texture = 0;
            std::string operation, entry;
            uint32_t mip = 0;
            bool estimatedBlitMip = false;
            uint64_t writeFrame = 0;
            size_t commandIndex = SIZE_MAX;
            std::array<uint32_t, 4> region{};  // x, y, width, height on the destination
            size_t program = SIZE_MAX;
            size_t depthInput = SIZE_MAX;
            std::vector<size_t> blendInputs;
            std::vector<size_t> inputs;  // indices in this trace, not resource ids (the same texture can be reused)
        };
        struct Blit {
            uint64_t count = 0, frame = 0;
            uint32_t width = 0, height = 0, targetWidth = 0, targetHeight = 0;
            Id source = 0;
            std::string sourceName;
            std::vector<ProgramUse> programs;  // current counts plus retained writers with no new commands
            std::vector<TextureStep> producers;
            bool truncated = false;
        } sdr, hdr;
        uint64_t skippedNoTarget = 0;
    };
    Presentation presentation() const;
    /// The renderer reports the GPU time of a whole frame here (a few frames after it ran).
    void recordFrameTime(uint64_t frame, double ms);
    /// The newest frame for which both times are known. False after incomplete pass timing until a complete frame finishes.
    bool latestFrameTimings(FrameTimings& out) const;

    std::vector<std::string> debugInventory() const;

private:
    Gpu();
    struct Impl;
    std::unique_ptr<Impl> impl_;
    std::atomic<uint32_t> generation_{1};
};

nvrhi::Format parseFormat(const std::string& name);

}  // namespace nova::gpu
