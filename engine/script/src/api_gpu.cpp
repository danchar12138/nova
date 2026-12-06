// Implementations of the native GPU API declared in api/gpu_api.h. Thin: validate, then forward to nova::gpu::Gpu.

#include "../api/gpu_api.h"

#include <format>

#include "host_internal.h"

namespace nova::script::api {
namespace {

gpu::Gpu* gpuOrNull() { return bindingContext().services ? bindingContext().services->gpu : nullptr; }

Error noGpu() { return makeError(err::GPU_7, "the GPU layer is not available in this run (headless script tests have no device)"); }

#define NOVA_NEED_GPU()           \
    gpu::Gpu* g = gpuOrNull();    \
    if (!g) return noGpu()

Result<void> requireValid(gpu::Gpu& g, uint64_t id, const char* what) {
    if (!g.valid(id)) {
        return makeError(err::HANDLE_1, std::format("{}: the GPU object (id {}) was disposed or never existed", what, id));
    }
    return {};
}

std::vector<uint8_t> padParams(std::span<const uint8_t> params) {
    std::vector<uint8_t> out(params.begin(), params.end());
    out.resize((out.size() + 3) & ~size_t(3), 0);  // root constants are 32-bit words
    return out;
}

}  // namespace

Result<gpu::VideoMemory> gpuVideoMemory() {
    NOVA_NEED_GPU();
    gpu::VideoMemory m;
    if (rhi::Device* d = g->rhiDevice()) {
        m.usageMB = static_cast<double>(d->videoMemoryUsageMB());
        m.budgetMB = static_cast<double>(d->videoMemoryBudgetMB());
        m.totalMB = static_cast<double>(d->adapter().dedicatedVramMB);
    }
    return m;
}

Result<gpu::ResourceInfo> gpuCreateBuffer(const gpu::BufferDesc& desc) {
    NOVA_NEED_GPU();
    return g->createBuffer(desc);
}
Result<gpu::ResourceInfo> gpuCreateTexture(const gpu::TextureDesc& desc) {
    NOVA_NEED_GPU();
    return g->createTexture(desc);
}
Result<gpu::ResourceInfo> gpuCreateSampler(const gpu::SamplerDesc& desc) {
    NOVA_NEED_GPU();
    return g->createSampler(desc);
}
bool gpuRayTracingSupported() {
    gpu::Gpu* g = gpuOrNull();
    return g && g->rayTracingSupported();
}
Result<gpu::ResourceInfo> gpuCreateAccelStruct(const gpu::AccelStructDesc& desc) {
    NOVA_NEED_GPU();
    return g->createAccelStruct(desc);
}
Result<void> gpuBuildAccelStruct(uint64_t as, const gpu::TlasBuildArgs& instances) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, as, "buildAccelStruct"); !r) return r;
    gpu::CmdBuildAccel c;
    c.as = as;
    c.top = instances.tlas != 0;
    c.update = instances.update;
    if (c.top) {
        const size_t n = instances.ids.size();
        if (instances.transforms.size() != n * 12 || instances.blas.size() != n || instances.flags.size() != n) {
            return makeError(err::GPU_7, "buildAccelStruct: transforms (12 floats), blas, ids and flags must describe the same number of instances");
        }
        for (uint64_t b : instances.blas) {
            if (auto r = requireValid(*g, b, "buildAccelStruct instance"); !r) return r;
        }
        c.transforms = instances.transforms;
        c.blas = instances.blas;
        c.ids = instances.ids;
        c.flags = instances.flags;
    }
    g->record(std::move(c));
    return {};
}
Result<gpu::PipelineInfo> gpuCreateComputePipeline(const gpu::ComputePipelineDesc& desc) {
    NOVA_NEED_GPU();
    return g->createComputePipeline(desc);
}
Result<gpu::PipelineInfo> gpuCreateGraphicsPipeline(const gpu::GraphicsPipelineDesc& desc) {
    NOVA_NEED_GPU();
    return g->createGraphicsPipeline(desc);
}
Result<gpu::PipelineInfo> gpuPipelineInfo(uint64_t id) {
    NOVA_NEED_GPU();
    return g->pipelineInfo(id);
}
uint32_t gpuPipelineVersion(uint64_t id) {
    gpu::Gpu* g = gpuOrNull();
    return g ? g->pipelineVersion(id) : 0;
}
Result<void> gpuDestroy(uint64_t id) {
    NOVA_NEED_GPU();
    return g->destroy(id);
}
bool gpuValid(uint64_t id) {
    gpu::Gpu* g = gpuOrNull();
    return g && g->valid(id);
}
Result<void> gpuSetPersistent(uint64_t id, bool persistent) {
    NOVA_NEED_GPU();
    return g->setPersistent(id, persistent);
}
uint32_t gpuBeginGeneration() {
    gpu::Gpu* g = gpuOrNull();
    return g ? g->beginGeneration() : 0;
}
void gpuReleaseBefore(uint32_t generation) {
    if (gpu::Gpu* g = gpuOrNull()) g->releaseBefore(generation);
}

Result<void> gpuWriteBuffer(uint64_t buffer, uint64_t offset, std::span<const uint8_t> data) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, buffer, "writeBuffer"); !r) return r;
    g->record(gpu::CmdWriteBuffer{buffer, offset, std::vector<uint8_t>(data.begin(), data.end())});
    return {};
}

Result<void> gpuWriteTexture(uint64_t texture, uint32_t mip, uint32_t layer, uint32_t rowPitch, std::span<const uint8_t> data) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, texture, "writeTexture"); !r) return r;
    g->record(gpu::CmdWriteTexture{texture, mip, layer, rowPitch, std::vector<uint8_t>(data.begin(), data.end())});
    return {};
}

Result<void> gpuClearTexture(uint64_t texture, float r, float gr, float b, float a, float depth) {
    NOVA_NEED_GPU();
    if (auto v = requireValid(*g, texture, "clearTexture"); !v) return v;
    g->record(gpu::CmdClearTexture{texture, {r, gr, b, a}, depth});
    return {};
}

Result<void> gpuDispatch(uint64_t pipeline, std::span<const uint8_t> params, uint32_t x, uint32_t y, uint32_t z,
                         const std::vector<uint64_t>& reads, const std::vector<uint64_t>& writes) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, pipeline, "dispatch"); !r) return r;
    if (params.size() > gpu::kMaxParamBytes) {
        return makeError(err::GPU_7, std::format("dispatch: the parameter block is {} bytes, the limit is {}; move large data into a buffer and pass its handle",
                                                 params.size(), gpu::kMaxParamBytes));
    }
    for (uint64_t id : reads) {
        if (auto r = requireValid(*g, id, "dispatch reads"); !r) return r;
    }
    for (uint64_t id : writes) {
        if (auto r = requireValid(*g, id, "dispatch writes"); !r) return r;
    }
    gpu::CmdDispatch c;
    c.pipeline = pipeline;
    c.params = padParams(params);
    c.x = x;
    c.y = y;
    c.z = z;
    c.reads = reads;
    c.writes = writes;
    g->record(std::move(c));
    return {};
}

Result<void> gpuDispatchIndirect(uint64_t pipeline, std::span<const uint8_t> params, uint64_t indirectBuffer, uint64_t indirectOffset,
                                 const std::vector<uint64_t>& reads, const std::vector<uint64_t>& writes) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, pipeline, "dispatchIndirect"); !r) return r;
    if (auto r = requireValid(*g, indirectBuffer, "dispatchIndirect buffer"); !r) return r;
    if (params.size() > gpu::kMaxParamBytes) {
        return makeError(err::GPU_7, std::format("dispatch: the parameter block is {} bytes, the limit is {}; move large data into a buffer and pass its handle",
                                                 params.size(), gpu::kMaxParamBytes));
    }
    for (uint64_t id : reads) {
        if (auto r = requireValid(*g, id, "dispatch reads"); !r) return r;
    }
    for (uint64_t id : writes) {
        if (auto r = requireValid(*g, id, "dispatch writes"); !r) return r;
    }
    gpu::CmdDispatch c;
    c.pipeline = pipeline;
    c.params = padParams(params);
    c.x = c.y = c.z = 1;
    c.reads = reads;
    c.writes = writes;
    c.indirectBuffer = indirectBuffer;
    c.indirectOffset = indirectOffset;
    g->record(std::move(c));
    return {};
}

Result<void> gpuDraw(const gpu::DrawArgs& args, std::span<const uint8_t> params) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, args.pipeline, "draw"); !r) return r;
    if (params.size() > gpu::kMaxParamBytes) {
        return makeError(err::GPU_7, std::format("draw: the parameter block is {} bytes, the limit is {}", params.size(), gpu::kMaxParamBytes));
    }
    for (uint64_t id : args.colorTargets) {
        if (auto r = requireValid(*g, id, "draw colorTargets"); !r) return r;
    }
    if (args.depthTarget) {
        if (auto r = requireValid(*g, args.depthTarget, "draw depthTarget"); !r) return r;
    }
    for (uint64_t id : args.reads) {
        if (auto r = requireValid(*g, id, "draw reads"); !r) return r;
    }
    for (uint64_t id : args.writes) {
        if (auto r = requireValid(*g, id, "draw writes"); !r) return r;
    }
    gpu::CmdDraw c{};
    c.pipeline = args.pipeline;
    c.params = padParams(params);
    c.colorTargets = args.colorTargets;
    c.depthTarget = args.depthTarget;
    c.vertexCount = args.vertexCount;
    c.instanceCount = args.instanceCount;
    c.groupsX = args.groupsX;
    c.groupsY = args.groupsY;
    c.groupsZ = args.groupsZ;
    if (args.instanceBuffer) {
        if (auto r = requireValid(*g, args.instanceBuffer, "draw instanceBuffer"); !r) return r;
    }
    if (args.indirectBuffer) {
        if (auto r = requireValid(*g, args.indirectBuffer, "draw indirectBuffer"); !r) return r;
    }
    c.instanceBuffer = args.instanceBuffer;
    c.instanceBufferOffset = args.instanceBufferOffset;
    c.indirectBuffer = args.indirectBuffer;
    c.indirectOffset = args.indirectOffset;
    c.indirectCount = args.indirectCount;
    c.clearColor = args.clearColor;
    for (size_t i = 0; i < 4; ++i) c.clearValue[i] = i < args.clearValue.size() ? args.clearValue[i] : (i == 3 ? 1.0f : 0.0f);
    c.clearDepth = args.clearDepth;
    c.depthValue = args.depthValue;
    c.reads = args.reads;
    c.writes = args.writes;
    g->record(std::move(c));
    return {};
}

Result<void> gpuCopyBuffer(uint64_t src, uint64_t dst, uint64_t srcOffset, uint64_t dstOffset, uint64_t size) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, src, "copyBuffer src"); !r) return r;
    if (auto r = requireValid(*g, dst, "copyBuffer dst"); !r) return r;
    g->record(gpu::CmdCopyBuffer{src, dst, srcOffset, dstOffset, size});
    return {};
}

Result<void> gpuCopyTexture(uint64_t src, uint64_t dst) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, src, "copyTexture src"); !r) return r;
    if (auto r = requireValid(*g, dst, "copyTexture dst"); !r) return r;
    g->record(gpu::CmdCopyTexture{src, dst});
    return {};
}

Result<double> gpuReadBuffer(uint64_t buffer, uint64_t offset, uint64_t size) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, buffer, "readBuffer"); !r) return r.error();
    if (size == 0) return makeError(err::GPU_7, "readBuffer: size must be greater than 0 bytes");
    return static_cast<double>(g->record(gpu::CmdReadBuffer{buffer, offset, size, 0}));
}

Result<double> gpuReadTexture(uint64_t texture) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, texture, "readTexture"); !r) return r.error();
    return static_cast<double>(g->record(gpu::CmdReadTexture{texture, 0}));
}

std::vector<gpu::ReadbackResult> gpuPollReadbacks() {
    gpu::Gpu* g = gpuOrNull();
    return g ? g->pollReadbacks() : std::vector<gpu::ReadbackResult>{};
}

Result<void> gpuPresent(uint64_t texture) {
    NOVA_NEED_GPU();
    if (auto r = requireValid(*g, texture, "present"); !r) return r;
    g->record(gpu::CmdPresent{texture});
    return {};
}

Result<void> gpuNative(const gpu::NativeArgs& args) {
    NOVA_NEED_GPU();
    for (uint64_t id : args.textures) {
        if (id != 0) {
            if (auto r = requireValid(*g, id, "native texture"); !r) return r;
        }
    }
    g->record(gpu::CmdNative{args.name, args.textures, args.values});
    return {};
}

Result<std::string> gpuService(const std::string& name, const std::string& requestJson) {
    gpu::Gpu* g = gpuOrNull();
    if (!g) return makeError(err::GPU_7, "native service '" + name + "' needs a GPU; this run has none");
    return g->callService(name, requestJson);
}

void gpuPassBegin(std::string name) {
    if (gpu::Gpu* g = gpuOrNull()) g->record(gpu::CmdPassBegin{std::move(name)});
}

}  // namespace nova::script::api
