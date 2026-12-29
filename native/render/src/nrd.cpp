#include "nova/render/nrd.h"

#include <NRD.h>

#include <algorithm>
#include <cstring>
#include <format>
#include <vector>

#include "nova/core/log.h"

namespace nova::render {

namespace {

constexpr nrd::Identifier kReblur = 1, kSigma = 2;

nvrhi::Format toNvrhi(nrd::Format f) {
    using F = nrd::Format;
    switch (f) {
        case F::R8_UNORM: return nvrhi::Format::R8_UNORM;
        case F::R8_SNORM: return nvrhi::Format::R8_SNORM;
        case F::R8_UINT: return nvrhi::Format::R8_UINT;
        case F::R8_SINT: return nvrhi::Format::R8_SINT;
        case F::RG8_UNORM: return nvrhi::Format::RG8_UNORM;
        case F::RG8_SNORM: return nvrhi::Format::RG8_SNORM;
        case F::RG8_UINT: return nvrhi::Format::RG8_UINT;
        case F::RG8_SINT: return nvrhi::Format::RG8_SINT;
        case F::RGBA8_UNORM: return nvrhi::Format::RGBA8_UNORM;
        case F::RGBA8_SNORM: return nvrhi::Format::RGBA8_SNORM;
        case F::RGBA8_UINT: return nvrhi::Format::RGBA8_UINT;
        case F::RGBA8_SINT: return nvrhi::Format::RGBA8_SINT;
        case F::RGBA8_SRGB: return nvrhi::Format::SRGBA8_UNORM;
        case F::R16_UNORM: return nvrhi::Format::R16_UNORM;
        case F::R16_SNORM: return nvrhi::Format::R16_SNORM;
        case F::R16_UINT: return nvrhi::Format::R16_UINT;
        case F::R16_SINT: return nvrhi::Format::R16_SINT;
        case F::R16_SFLOAT: return nvrhi::Format::R16_FLOAT;
        case F::RG16_UNORM: return nvrhi::Format::RG16_UNORM;
        case F::RG16_SNORM: return nvrhi::Format::RG16_SNORM;
        case F::RG16_UINT: return nvrhi::Format::RG16_UINT;
        case F::RG16_SINT: return nvrhi::Format::RG16_SINT;
        case F::RG16_SFLOAT: return nvrhi::Format::RG16_FLOAT;
        case F::RGBA16_UNORM: return nvrhi::Format::RGBA16_UNORM;
        case F::RGBA16_SNORM: return nvrhi::Format::RGBA16_SNORM;
        case F::RGBA16_UINT: return nvrhi::Format::RGBA16_UINT;
        case F::RGBA16_SINT: return nvrhi::Format::RGBA16_SINT;
        case F::RGBA16_SFLOAT: return nvrhi::Format::RGBA16_FLOAT;
        case F::R32_UINT: return nvrhi::Format::R32_UINT;
        case F::R32_SINT: return nvrhi::Format::R32_SINT;
        case F::R32_SFLOAT: return nvrhi::Format::R32_FLOAT;
        case F::RG32_UINT: return nvrhi::Format::RG32_UINT;
        case F::RG32_SINT: return nvrhi::Format::RG32_SINT;
        case F::RG32_SFLOAT: return nvrhi::Format::RG32_FLOAT;
        case F::RGB32_UINT: return nvrhi::Format::RGB32_UINT;
        case F::RGB32_SINT: return nvrhi::Format::RGB32_SINT;
        case F::RGB32_SFLOAT: return nvrhi::Format::RGB32_FLOAT;
        case F::RGBA32_UINT: return nvrhi::Format::RGBA32_UINT;
        case F::RGBA32_SINT: return nvrhi::Format::RGBA32_SINT;
        case F::RGBA32_SFLOAT: return nvrhi::Format::RGBA32_FLOAT;
        case F::R10_G10_B10_A2_UNORM: return nvrhi::Format::R10G10B10A2_UNORM;
        case F::R11_G11_B10_UFLOAT: return nvrhi::Format::R11G11B10_FLOAT;
        default: return nvrhi::Format::UNKNOWN;
    }
}

}  // namespace

struct Nrd::Impl {
    rhi::Device* device = nullptr;
    nrd::Instance* instance = nullptr;
    const nrd::InstanceDesc* desc = nullptr;

    struct PipelineState {
        nvrhi::ShaderHandle shader;
        nvrhi::BindingLayoutHandle resourceLayout;
        uint32_t constantIndex = 0;
        nvrhi::ComputePipelineHandle pipeline;
        uint32_t textures = 0, storages = 0;
    };
    std::vector<PipelineState> pipelines;
    // NRD uses two layouts: samplers alone or samplers plus a volatile constant buffer.
    // Rebuilding these per dispatch exhausts the sampler heap before a large batch retires.
    nvrhi::BindingLayoutHandle constantLayouts[2];
    nvrhi::BindingSetHandle constantSets[2];
    nvrhi::SamplerHandle samplers[2];
    nvrhi::BufferHandle constants;
    std::vector<nvrhi::TextureHandle> permanent, transient;
    uint32_t poolWidth = 0, poolHeight = 0;
    bool hasSigma = false;
    uint32_t lastFrameIndex = ~0u;

    ~Impl() {
        if (instance) nrd::DestroyInstance(*instance);
    }

    Result<void> init(bool sigma) {
        hasSigma = sigma;
        nrd::DenoiserDesc denoisers[] = {{kReblur, nrd::Denoiser::REBLUR_DIFFUSE_SPECULAR},
                                         {kSigma, nrd::Denoiser::SIGMA_SHADOW}};
        nrd::InstanceCreationDesc create{};
        create.denoisers = denoisers;
        create.denoisersNum = sigma ? 2 : 1;
        if (nrd::Result r = nrd::CreateInstance(create, instance); r != nrd::Result::SUCCESS) {
            return makeError(err::RENDER_4, std::format("nrd::CreateInstance failed ({})", static_cast<int>(r)));
        }
        desc = nrd::GetInstanceDesc(*instance);
        nvrhi::IDevice* dev = device->nvrhi();
        for (uint32_t i = 0; i < 2; ++i) {
            nvrhi::SamplerDesc sd;
            sd.setAllFilters(i == 1).setAllAddressModes(nvrhi::SamplerAddressMode::Clamp);
            samplers[i] = dev->createSampler(sd);
        }
        nvrhi::BufferDesc bd;
        bd.setByteSize((desc->constantBufferMaxDataSize + 255u) & ~255u).setIsVolatile(true).setIsConstantBuffer(true).setMaxVersions(256).setDebugName("nrd constants");
        constants = dev->createBuffer(bd);

        pipelines.resize(desc->pipelinesNum);
        for (uint32_t i = 0; i < desc->pipelinesNum; ++i) {
            const nrd::PipelineDesc& pd = desc->pipelines[i];
            PipelineState& ps = pipelines[i];
            nvrhi::ShaderDesc sdesc(nvrhi::ShaderType::Compute);
            sdesc.setEntryName(desc->shaderEntryPoint).setDebugName(pd.shaderIdentifier);
            ps.shader = dev->createShader(sdesc, pd.computeShaderDXIL.bytecode, pd.computeShaderDXIL.size);
            if (!ps.shader) return makeError(err::RENDER_4, std::format("NRD shader {} could not be created", pd.shaderIdentifier));
            nvrhi::BindingLayoutDesc resources;
            resources.setVisibility(nvrhi::ShaderType::Compute).setRegisterSpace(desc->resourcesSpaceIndex);
            for (uint32_t r = 0; r < pd.resourceRangesNum; ++r) {
                const nrd::ResourceRangeDesc& range = pd.resourceRanges[r];
                for (uint32_t k = 0; k < range.descriptorsNum; ++k) {
                    if (range.descriptorType == nrd::DescriptorType::TEXTURE) {
                        resources.addItem(nvrhi::BindingLayoutItem::Texture_SRV(desc->resourcesBaseRegisterIndex + ps.textures));
                        ++ps.textures;
                    } else {
                        resources.addItem(nvrhi::BindingLayoutItem::Texture_UAV(desc->resourcesBaseRegisterIndex + ps.storages));
                        ++ps.storages;
                    }
                }
            }
            ps.resourceLayout = dev->createBindingLayout(resources);
            ps.constantIndex = pd.hasConstantData ? 1u : 0u;
            auto& layout = constantLayouts[ps.constantIndex];
            if (!layout) {
                nvrhi::BindingLayoutDesc bindings;
                bindings.setVisibility(nvrhi::ShaderType::Compute)
                    .setRegisterSpace(desc->constantBufferAndSamplersSpaceIndex);
                nvrhi::BindingSetDesc set;
                if (pd.hasConstantData) {
                    bindings.addItem(
                        nvrhi::BindingLayoutItem::VolatileConstantBuffer(desc->constantBufferRegisterIndex));
                    set.addItem(nvrhi::BindingSetItem::ConstantBuffer(desc->constantBufferRegisterIndex, constants));
                }
                for (uint32_t s = 0; s < desc->samplersNum; ++s) {
                    bindings.addItem(nvrhi::BindingLayoutItem::Sampler(desc->samplersBaseRegisterIndex + s));
                    set.addItem(
                        nvrhi::BindingSetItem::Sampler(desc->samplersBaseRegisterIndex + s, samplers[std::min(s, 1u)]));
                }
                layout = dev->createBindingLayout(bindings);
                if (!layout)
                    return makeError(err::RENDER_4, "NRD sampler layout could not be created");
                constantSets[ps.constantIndex] = dev->createBindingSet(set, layout);
                if (!constantSets[ps.constantIndex])
                    return makeError(err::RENDER_4, "NRD sampler bindings could not be created");
            }
            nvrhi::ComputePipelineDesc cp;
            cp.setComputeShader(ps.shader).addBindingLayout(ps.resourceLayout).addBindingLayout(layout);
            ps.pipeline = dev->createComputePipeline(cp);
            if (!ps.pipeline) return makeError(err::RENDER_4, std::format("NRD pipeline {} could not be created", pd.shaderIdentifier));
        }
        return {};
    }

    void createPools(uint32_t width, uint32_t height) {
        nvrhi::IDevice* dev = device->nvrhi();
        auto make = [&](const nrd::TextureDesc& t, const char* kind, size_t index) {
            nvrhi::TextureDesc td;
            td.width = std::max(1u, (width + t.downsampleFactor - 1) / t.downsampleFactor);
            td.height = std::max(1u, (height + t.downsampleFactor - 1) / t.downsampleFactor);
            td.format = toNvrhi(t.format);
            td.isUAV = true;
            td.initialState = nvrhi::ResourceStates::ShaderResource;
            td.keepInitialState = true;
            td.debugName = std::format("nrd {} {}", kind, index);
            return dev->createTexture(td);
        };
        permanent.clear();
        transient.clear();
        for (uint32_t i = 0; i < desc->permanentPoolSize; ++i) permanent.push_back(make(desc->permanentPool[i], "permanent", i));
        for (uint32_t i = 0; i < desc->transientPoolSize; ++i) transient.push_back(make(desc->transientPool[i], "transient", i));
        poolWidth = width;
        poolHeight = height;
    }
};

Nrd::Nrd(rhi::Device& device) : impl_(std::make_unique<Impl>()) { impl_->device = &device; }
Nrd::~Nrd() = default;

Result<std::unique_ptr<Nrd>> Nrd::create(rhi::Device& device, bool sigma) {
    std::unique_ptr<Nrd> self(new Nrd(device));
    if (auto r = self->impl_->init(sigma); !r)
        return r.error();
    return self;
}

Result<void> Nrd::denoise(nvrhi::ICommandList* cmd, const NrdFrame& in) {
    Impl& d = *impl_;
    if (!in.motion || !in.normalRoughness || !in.viewZ || !in.diffuseIn || !in.specularIn || !in.diffuseOut || !in.specularOut || in.width == 0 || in.height == 0) {
        return makeError(err::RENDER_4, "NRD needs motion, normal/roughness, view z, the noisy diffuse and specular signals and their outputs");
    }
    const bool sigma = in.penumbra && in.shadow;
    if (sigma != d.hasSigma)
        return makeError(err::RENDER_4, "NRD shadow layout changed without replacing the view history");
    bool reset = in.reset || in.frameIndex != d.lastFrameIndex + 1u;
    if (d.poolWidth != in.width || d.poolHeight != in.height) {
        if (d.poolWidth)
            d.device->waitIdle();
        d.createPools(in.width, in.height);
        reset = true;
    }
    nrd::CommonSettings common{};
    std::memcpy(common.viewToClipMatrix, in.viewToClip, sizeof(common.viewToClipMatrix));
    std::memcpy(common.viewToClipMatrixPrev, in.viewToClipPrev, sizeof(common.viewToClipMatrixPrev));
    std::memcpy(common.worldToViewMatrix, in.worldToView, sizeof(common.worldToViewMatrix));
    std::memcpy(common.worldToViewMatrixPrev, in.worldToViewPrev, sizeof(common.worldToViewMatrixPrev));
    common.motionVectorScale[0] = 1.0f;
    common.motionVectorScale[1] = 1.0f;
    common.motionVectorScale[2] = 0.0f;
    common.cameraJitter[0] = in.jitter[0];
    common.cameraJitter[1] = in.jitter[1];
    common.cameraJitterPrev[0] = in.jitterPrev[0];
    common.cameraJitterPrev[1] = in.jitterPrev[1];
    common.resourceSize[0] = common.resourceSizePrev[0] = common.rectSize[0] = common.rectSizePrev[0] = static_cast<uint16_t>(in.width);
    common.resourceSize[1] = common.resourceSizePrev[1] = common.rectSize[1] = common.rectSizePrev[1] = static_cast<uint16_t>(in.height);
    common.timeDeltaBetweenFrames = in.frameMs;
    common.denoisingRange = 1.0e6f;
    common.frameIndex = in.frameIndex;
    common.accumulationMode = reset ? nrd::AccumulationMode::CLEAR_AND_RESTART : nrd::AccumulationMode::CONTINUE;
    common.isMotionVectorInWorldSpace = false;
    common.isHistoryConfidenceAvailable = in.confidence != nullptr;
    if (nrd::Result r = nrd::SetCommonSettings(*d.instance, common); r != nrd::Result::SUCCESS) {
        return makeError(err::RENDER_4, std::format("nrd::SetCommonSettings failed ({})", static_cast<int>(r)));
    }
    nrd::ReblurSettings reblur{};
    // REBLUR measures spatial kernels in render pixels. Bound their share of the
    // shorter axis on small targets without increasing the default on large views.
    const float scale = std::min(1.0f, static_cast<float>(std::min(in.width, in.height)) / 720.0f);
    reblur.specularPrepassBlurRadius *= scale;
    reblur.maxBlurRadius = std::max(reblur.minBlurRadius, reblur.maxBlurRadius * scale);
    // Keep enough separation to decorrelate neighboring stochastic opacity samples.
    reblur.historyFixBasePixelStride =
        std::max(4u, static_cast<uint32_t>(reblur.historyFixBasePixelStride * scale + 0.5f));
    if (nrd::Result r = nrd::SetDenoiserSettings(*d.instance, kReblur, &reblur); r != nrd::Result::SUCCESS) {
        return makeError(err::RENDER_4, std::format("nrd::SetDenoiserSettings failed ({})", static_cast<int>(r)));
    }
    const nrd::DispatchDesc* dispatches = nullptr;
    uint32_t dispatchCount = 0;
    if (sigma) {
        nrd::SigmaSettings shadow{};
        std::memcpy(shadow.lightDirection, in.toSun, sizeof(in.toSun));
        shadow.maxStabilizedFrameNum =
            std::min(nrd::SIGMA_MAX_HISTORY_FRAME_NUM,
                     nrd::GetMaxAccumulatedFrameNum(0.08f, 1000.f / std::max(1.f, in.frameMs)));
        if (nrd::SetDenoiserSettings(*d.instance, kSigma, &shadow) != nrd::Result::SUCCESS)
            return makeError(err::RENDER_4, "NRD rejected SIGMA sun settings");
    }
    const nrd::Identifier ids[] = {kReblur, kSigma};
    if (nrd::Result r = nrd::GetComputeDispatches(*d.instance, ids, sigma ? 2 : 1, dispatches, dispatchCount);
        r != nrd::Result::SUCCESS) {
        return makeError(err::RENDER_4, std::format("nrd::GetComputeDispatches failed ({})", static_cast<int>(r)));
    }

    auto external = [&](nrd::ResourceType type) -> nvrhi::ITexture* {
        using T = nrd::ResourceType;
        switch (type) {
            case T::IN_PENUMBRA:
                return in.penumbra;
            case T::OUT_SHADOW_TRANSLUCENCY:
                return in.shadow;
            case T::IN_DIFF_CONFIDENCE:
            case T::IN_SPEC_CONFIDENCE:
                return in.confidence;
            case T::IN_MV: return in.motion;
            case T::IN_NORMAL_ROUGHNESS: return in.normalRoughness;
            case T::IN_VIEWZ: return in.viewZ;
            case T::IN_DIFF_RADIANCE_HITDIST: return in.diffuseIn;
            case T::IN_SPEC_RADIANCE_HITDIST: return in.specularIn;
            case T::OUT_DIFF_RADIANCE_HITDIST: return in.diffuseOut;
            case T::OUT_SPEC_RADIANCE_HITDIST: return in.specularOut;
            default: return nullptr;
        }
    };
    if (in.confidence)
        cmd->setTextureState(in.confidence, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    for (nvrhi::ITexture* t : {in.motion, in.normalRoughness, in.viewZ, in.diffuseIn, in.specularIn}) cmd->setTextureState(t, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    for (nvrhi::ITexture* t : {in.diffuseOut, in.specularOut}) cmd->setTextureState(t, nvrhi::AllSubresources, nvrhi::ResourceStates::UnorderedAccess);
    cmd->commitBarriers();

    nvrhi::IDevice* dev = d.device->nvrhi();
    for (uint32_t i = 0; i < dispatchCount; ++i) {
        const nrd::DispatchDesc& dd = dispatches[i];
        Impl::PipelineState& ps = d.pipelines[dd.pipelineIndex];
        nvrhi::BindingSetDesc resources;
        uint32_t srv = 0, uav = 0;
        for (uint32_t r = 0; r < dd.resourcesNum; ++r) {
            const nrd::ResourceDesc& rd = dd.resources[r];
            nvrhi::ITexture* tex = nullptr;
            if (rd.type == nrd::ResourceType::TRANSIENT_POOL) tex = d.transient[rd.indexInPool];
            else if (rd.type == nrd::ResourceType::PERMANENT_POOL) tex = d.permanent[rd.indexInPool];
            else tex = external(rd.type);
            if (!tex) return makeError(err::RENDER_4, std::format("NRD asked for a resource ({}) that the renderer does not provide", nrd::GetResourceTypeString(rd.type)));
            if (rd.descriptorType == nrd::DescriptorType::TEXTURE) resources.addItem(nvrhi::BindingSetItem::Texture_SRV(d.desc->resourcesBaseRegisterIndex + srv++, tex));
            else resources.addItem(nvrhi::BindingSetItem::Texture_UAV(d.desc->resourcesBaseRegisterIndex + uav++, tex));
        }
        if (dd.constantBufferDataSize > 0)
            cmd->writeBuffer(d.constants, dd.constantBufferData, dd.constantBufferDataSize);
        nvrhi::BindingSetHandle set0 = dev->createBindingSet(resources, ps.resourceLayout);
        nvrhi::ComputeState state;
        state.setPipeline(ps.pipeline).addBindingSet(set0).addBindingSet(d.constantSets[ps.constantIndex]);
        cmd->setComputeState(state);
        cmd->dispatch(dd.gridWidth, dd.gridHeight, 1);
    }
    d.lastFrameIndex = in.frameIndex;
    return {};
}

}  // namespace nova::render
