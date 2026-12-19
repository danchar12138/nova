#include "nova/render/streamline.h"

#include <d3d12.h>
#include <dxgi1_6.h>

#include <algorithm>
#include <cstring>
#include <format>
#include <iterator>
#include <mutex>

#include <sl.h>
#include <sl_consts.h>
#include <sl_dlss.h>
#include <sl_dlss_d.h>
#include <sl_dlss_g.h>
#include <sl_pcl.h>
#include <sl_reflex.h>

#include "nova/core/log.h"
#include "nova/core/profile.h"

namespace nova::render {
namespace {

void SLLog(sl::LogType type, const char* message) {
    std::string text = message ? message : "";
    while (!text.empty() && (text.back() == '\n' || text.back() == '\r')) text.pop_back();
    if (text.empty()) return;
    switch (type) {
        case sl::LogType::eInfo: log::info("streamline", "{}", text); break;
        case sl::LogType::eWarn: log::warn(err::UPSCALE_2, "streamline", "{}", text); break;
        default: log::error(err::UPSCALE_2, "streamline", "{}", text); break;
    }
}

sl::DLSSMode toSl(UpscaleQuality quality) {
    switch (quality) {
        case UpscaleQuality::Performance: return sl::DLSSMode::eMaxPerformance;
        case UpscaleQuality::Balanced: return sl::DLSSMode::eBalanced;
        case UpscaleQuality::Quality: return sl::DLSSMode::eMaxQuality;
        case UpscaleQuality::UltraPerformance: return sl::DLSSMode::eUltraPerformance;
        case UpscaleQuality::UltraQuality: return sl::DLSSMode::eUltraQuality;
        case UpscaleQuality::Dlaa: return sl::DLSSMode::eDLAA;
        default: return sl::DLSSMode::eOff;
    }
}

void setMatrix(sl::float4x4& out, const float* m) {
    for (int r = 0; r < 4; ++r) out.row[r] = sl::float4(m[r * 4 + 0], m[r * 4 + 1], m[r * 4 + 2], m[r * 4 + 3]);
}

constexpr uint32_t kStateInput = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE | D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE;
constexpr uint32_t kStateUav = D3D12_RESOURCE_STATE_UNORDERED_ACCESS;

}  // namespace

const char* streamlineResultName(int result) {
    static const char* names[] = {
        "eOk", "eErrorIO", "eErrorDriverOutOfDate", "eErrorOSOutOfDate", "eErrorOSDisabledHWS", "eErrorDeviceNotCreated",
        "eErrorNoSupportedAdapterFound", "eErrorAdapterNotSupported", "eErrorNoPlugins", "eErrorVulkanAPI", "eErrorDXGIAPI",
        "eErrorD3DAPI", "eErrorNRDAPI", "eErrorNVAPI", "eErrorReflexAPI", "eErrorNGXFailed", "eErrorJSONParsing",
        "eErrorMissingProxy", "eErrorMissingResourceState", "eErrorInvalidIntegration", "eErrorMissingInputParameter",
        "eErrorNotInitialized", "eErrorComputeFailed", "eErrorInitNotCalled", "eErrorExceptionHandler", "eErrorInvalidParameter",
        "eErrorMissingConstants", "eErrorDuplicatedConstants", "eErrorMissingOrInvalidAPI", "eErrorCommonConstantsMissing",
        "eErrorUnsupportedInterface", "eErrorFeatureMissing", "eErrorFeatureNotSupported", "eErrorFeatureMissingHooks",
        "eErrorFeatureFailedToLoad", "eErrorFeatureWrongPriority", "eErrorFeatureMissingDependency",
        "eErrorFeatureManagerInvalidState", "eErrorInvalidState", "eWarnOutOfVRAM"};
    if (result >= 0 && result < static_cast<int>(sizeof(names) / sizeof(names[0]))) return names[result];
    return "unknown";
}

struct Streamline::Impl {
    HMODULE interposer = nullptr;
    StreamlineFeatures features;
    bool initialised = false;
    bool attached = false;
    bool deviceSet = false;
    std::atomic<uint32_t> maxFrames{0};

    // Core API.
    PFun_slInit* slInit = nullptr;
    PFun_slShutdown* slShutdown = nullptr;
    PFun_slIsFeatureSupported* slIsFeatureSupported = nullptr;
    PFun_slEvaluateFeature* slEvaluateFeature = nullptr;
    PFun_slSetTagForFrame* slSetTagForFrame = nullptr;
    PFun_slSetConstants* slSetConstants = nullptr;
    PFun_slGetFeatureFunction* slGetFeatureFunction = nullptr;
    PFun_slGetNewFrameToken* slGetNewFrameToken = nullptr;
    PFun_slSetD3DDevice* slSetD3DDevice = nullptr;
    PFun_slFreeResources* slFreeResources = nullptr;
    PFun_slGetFeatureVersion* slGetFeatureVersion = nullptr;
    // Feature API.
    PFun_slDLSSSetOptions* slDLSSSetOptions = nullptr;
    PFun_slDLSSDSetOptions* slDLSSDSetOptions = nullptr;
    PFun_slDLSSGetOptimalSettings* slDLSSGetOptimalSettings = nullptr;
    PFun_slDLSSGSetOptions* slDLSSGSetOptions = nullptr;
    PFun_slDLSSGGetState* slDLSSGGetState = nullptr;
    PFun_slReflexSetOptions* slReflexSetOptions = nullptr;
    PFun_slReflexSleep* slReflexSleep = nullptr;
    PFun_slReflexGetState* slReflexGetState = nullptr;
    PFun_slPCLSetMarker* slPCLSetMarker = nullptr;

    rhi::CreateFactoryFn createFactory = nullptr;
    rhi::CreateDeviceFn createDevice = nullptr;

    std::wstring pluginDir, logDir;
    const wchar_t* pluginPaths[1] = {nullptr};

    // Configuration (written by any thread, applied on the render thread / the game thread for Reflex).
    std::atomic<uint32_t> quality{static_cast<uint32_t>(UpscaleQuality::Off)};
    std::atomic<uint32_t> framesShown{1};
    std::atomic<bool> reflexOn{false};
    std::atomic<uint32_t> reflexVersion{0};
    uint32_t reflexApplied = 0xffffffffu;
    std::mutex reflexMutex;

    // Render thread state.
    sl::ViewportHandle viewport{0};
    uint32_t dlssQuality = 0xffffffffu, dlssOutW = 0, dlssOutH = 0;
    float dlssExposure = -1.0f;
    uint32_t frameGenApplied = 0xffffffffu, frameGenW = 0, frameGenH = 0;
    bool frameGenUi = false;
    uint64_t constantsFrame = ~0ull;
    bool shuttingDown = false;
    Error presentationError;

    sl::FrameToken* token(uint64_t frame) {
        sl::FrameToken* t = nullptr;
        uint32_t index = static_cast<uint32_t>(frame);
        if (slGetNewFrameToken && slGetNewFrameToken(t, &index) != sl::Result::eOk) return nullptr;
        return t;
    }

    std::atomic<bool> reflexFailed{false};

    void applyReflex() {
        if (!features.reflex || !slReflexSetOptions) return;
        const uint32_t version = reflexVersion.load();
        std::lock_guard lock(reflexMutex);
        if (reflexApplied == version) return;
        reflexApplied = version;
        sl::ReflexOptions options{};
        options.mode = reflexOn.load() ? sl::ReflexMode::eLowLatency : sl::ReflexMode::eOff;
        options.useMarkersToOptimize = true;
        const sl::Result r = slReflexSetOptions(options);
        if (r != sl::Result::eOk) {
            reflexFailed = true;
            log::error(err::UPSCALE_2, "streamline", "slReflexSetOptions failed: {}", streamlineResultName(static_cast<int>(r)));
        }
    }
};

Streamline::Streamline() : impl_(std::make_unique<Impl>()) {}

Streamline::~Streamline() {
    Impl& d = *impl_;
    if (d.initialised && d.slShutdown) {
        if (d.attached && d.slFreeResources) {
            d.slFreeResources(sl::kFeatureDLSS, d.viewport);
        }
        d.slShutdown();
        d.initialised = false;
    }
    // The interposer stays loaded: the D3D12 device it proxies may outlive this object during process teardown.
}

Result<std::unique_ptr<Streamline>> Streamline::create(const StreamlineDesc& desc) {
    NOVA_ZONE("Streamline::create");
    std::unique_ptr<Streamline> self(new Streamline());
    Impl& d = *self->impl_;
    d.pluginDir = desc.pluginDir.wstring();
    d.logDir = desc.logDir.wstring();
    std::error_code ec;
    std::filesystem::create_directories(desc.logDir, ec);

    const std::filesystem::path dll = desc.pluginDir / "sl.interposer.dll";
    if (!std::filesystem::exists(dll, ec)) {
        return makeError(err::UPSCALE_1, "sl.interposer.dll not found in " + desc.pluginDir.string());
    }
    d.interposer = LoadLibraryW(dll.c_str());
    if (!d.interposer) {
        return makeError(err::UPSCALE_1, std::format("cannot load {} (Win32 error {})", dll.string(), GetLastError()));
    }
    auto fail = [&](const std::string& message) -> Result<std::unique_ptr<Streamline>> {
        return makeError(err::UPSCALE_1, message);
    };
#define NOVA_SL_LOAD(name)                                                                  \
    d.name = reinterpret_cast<PFun_##name*>(GetProcAddress(d.interposer, #name));           \
    if (!d.name) return fail("sl.interposer.dll does not export " #name);
    NOVA_SL_LOAD(slInit)
    NOVA_SL_LOAD(slShutdown)
    NOVA_SL_LOAD(slIsFeatureSupported)
    NOVA_SL_LOAD(slEvaluateFeature)
    NOVA_SL_LOAD(slSetTagForFrame)
    NOVA_SL_LOAD(slSetConstants)
    NOVA_SL_LOAD(slGetFeatureFunction)
    NOVA_SL_LOAD(slGetNewFrameToken)
    NOVA_SL_LOAD(slSetD3DDevice)
    NOVA_SL_LOAD(slFreeResources)
    NOVA_SL_LOAD(slGetFeatureVersion)
#undef NOVA_SL_LOAD
    d.createFactory = reinterpret_cast<rhi::CreateFactoryFn>(GetProcAddress(d.interposer, "CreateDXGIFactory2"));
    d.createDevice = reinterpret_cast<rhi::CreateDeviceFn>(GetProcAddress(d.interposer, "D3D12CreateDevice"));
    if (!d.createFactory || !d.createDevice) return fail("sl.interposer.dll does not export CreateDXGIFactory2 / D3D12CreateDevice");

    d.pluginPaths[0] = d.pluginDir.c_str();
    static const sl::Feature features[] = {sl::kFeatureDLSS, sl::kFeatureDLSS_RR, sl::kFeatureReflex, sl::kFeaturePCL, sl::kFeatureDLSS_G};
    sl::Preferences pref{};
    pref.showConsole = false;
    pref.logLevel = desc.verbose ? sl::LogLevel::eVerbose : sl::LogLevel::eDefault;
    pref.pathsToPlugins = d.pluginPaths;
    pref.numPathsToPlugins = 1;
    pref.pathToLogsAndData = d.logDir.c_str();
    pref.logMessageCallback = SLLog;
    // We track command list state ourselves (the gpu layer clears the NVRHI cache after every native pass); no downloads (eAllowOTA off).
    pref.flags = sl::PreferenceFlags::eDisableCLStateTracking | sl::PreferenceFlags::eUseFrameBasedResourceTagging;
    pref.featuresToLoad = features;
    pref.numFeaturesToLoad = static_cast<uint32_t>(std::size(features));
    pref.engine = sl::EngineType::eCustom;
    pref.engineVersion = "nova";
    pref.projectId = "c0f7a4de-31b6-4f0d-9d5b-6a1f2e8b7c43";
    pref.renderAPI = sl::RenderAPI::eD3D12;
    const sl::Result r = d.slInit(pref, sl::kSDKVersion);
    if (r != sl::Result::eOk) {
        return fail(std::format("slInit failed: {}", streamlineResultName(static_cast<int>(r))));
    }
    d.initialised = true;
    d.features.loaded = true;
    d.features.version = std::format("{}.{}.{}", SL_VERSION_MAJOR, SL_VERSION_MINOR, SL_VERSION_PATCH);
    log::info("streamline", "Streamline {} initialised (plugins: {})", d.features.version, desc.pluginDir.string());
    return self;
}

rhi::CreateFactoryFn Streamline::createFactory() const { return impl_->createFactory; }
rhi::CreateDeviceFn Streamline::createDevice() const { return impl_->createDevice; }

bool Streamline::setDevice(ID3D12Device* device) {
    Impl& d = *impl_;
    const sl::Result r = d.slSetD3DDevice(device);
    if (r != sl::Result::eOk) {
        log::warn(err::UPSCALE_1, "streamline", "slSetD3DDevice failed: {}", streamlineResultName(static_cast<int>(r)));
        return false;
    }
    d.deviceSet = true;
    return true;
}

Result<void> Streamline::attach(rhi::Device& device) {
    Impl& d = *impl_;
    if (!d.deviceSet) return makeError(err::UPSCALE_1, "Streamline did not get the D3D12 device");
    sl::Result r = sl::Result::eOk;
    d.attached = true;
    const platform::AdapterInfo& adapter = device.adapter();
    LUID luid{adapter.luidLow, static_cast<LONG>(adapter.luidHigh)};
    sl::AdapterInfo info{};
    info.deviceLUID = reinterpret_cast<uint8_t*>(&luid);
    info.deviceLUIDSizeInBytes = sizeof(LUID);

    auto probe = [&](sl::Feature feature, bool& supported, std::string& reason) {
        const sl::Result result = d.slIsFeatureSupported(feature, info);
        supported = result == sl::Result::eOk;
        if (!supported) reason = streamlineResultName(static_cast<int>(result));
    };
    probe(sl::kFeatureDLSS, d.features.dlss, d.features.dlssReason);
    probe(sl::kFeatureDLSS_RR, d.features.dlssRr, d.features.dlssRrReason);
    probe(sl::kFeatureDLSS_G, d.features.frameGeneration, d.features.frameGenerationReason);
    probe(sl::kFeatureReflex, d.features.reflex, d.features.reflexReason);
    bool pcl = false;
    std::string pclReason;
    probe(sl::kFeaturePCL, pcl, pclReason);
    if (d.features.reflex && !pcl) {
        d.features.reflex = false;
        d.features.reflexReason = "PCL " + pclReason;
    }

    auto fn = [&](sl::Feature feature, const char* name, auto& pointer) {
        void* p = nullptr;
        if (d.slGetFeatureFunction(feature, name, p) == sl::Result::eOk) pointer = reinterpret_cast<std::remove_reference_t<decltype(pointer)>>(p);
    };
    if (d.features.dlss) {
        fn(sl::kFeatureDLSS, "slDLSSSetOptions", d.slDLSSSetOptions);
        fn(sl::kFeatureDLSS, "slDLSSGetOptimalSettings", d.slDLSSGetOptimalSettings);
        if (!d.slDLSSSetOptions || !d.slDLSSGetOptimalSettings) {
            d.features.dlss = false;
            d.features.dlssReason = "missing slDLSS* functions";
        }
    }
    if (d.features.dlssRr) {
        fn(sl::kFeatureDLSS_RR, "slDLSSDSetOptions", d.slDLSSDSetOptions);
        if (!d.slDLSSDSetOptions) {
            d.features.dlssRr = false;
            d.features.dlssRrReason = "missing slDLSSD* functions";
        }
    }
    if (d.features.frameGeneration) {
        fn(sl::kFeatureDLSS_G, "slDLSSGSetOptions", d.slDLSSGSetOptions);
        fn(sl::kFeatureDLSS_G, "slDLSSGGetState", d.slDLSSGGetState);
        if (!d.slDLSSGSetOptions || !d.slDLSSGGetState) {
            d.features.frameGeneration = false;
            d.features.frameGenerationReason = "missing slDLSSG* functions";
        }
    }
    if (d.features.reflex) {
        fn(sl::kFeatureReflex, "slReflexSetOptions", d.slReflexSetOptions);
        fn(sl::kFeatureReflex, "slReflexSleep", d.slReflexSleep);
        fn(sl::kFeatureReflex, "slReflexGetState", d.slReflexGetState);
        fn(sl::kFeaturePCL, "slPCLSetMarker", d.slPCLSetMarker);
        if (!d.slReflexSetOptions || !d.slReflexSleep || !d.slPCLSetMarker) {
            d.features.reflex = false;
            d.features.reflexReason = "missing slReflex* / slPCL* functions";
        }
    }
    (void)r;
    log::info("streamline", "features on '{}': DLSS {}{}, frame generation {}{}, Reflex {}{}", adapter.name,
              d.features.dlss ? "yes" : "no", d.features.dlss ? "" : " (" + d.features.dlssReason + ")",
              d.features.frameGeneration ? "yes" : "no", d.features.frameGeneration ? "" : " (" + d.features.frameGenerationReason + ")",
              d.features.reflex ? "yes" : "no", d.features.reflex ? "" : " (" + d.features.reflexReason + ")");
    return {};
}

const StreamlineFeatures& Streamline::features() const { return impl_->features; }

void Streamline::setUpscale(UpscaleQuality quality) { impl_->quality = static_cast<uint32_t>(quality); }
UpscaleQuality Streamline::upscale() const { return static_cast<UpscaleQuality>(impl_->quality.load()); }
uint32_t Streamline::maxGeneratedFrames() const { return impl_->maxFrames.load(); }
bool Streamline::reflexFailed() const { return impl_->reflexFailed.load(); }
Result<void> Streamline::setFrameGeneration(uint32_t framesShown) {
    const auto limit = maxGeneratedFrames();
    if (!validFrameCount(framesShown, limit)) {
        return makeError(err::UPSCALE_3, std::format("framegen={}x exceeds the available range 1..{}", framesShown, limit ? limit + 1 : 4));
    }
    if (framesShown > 1 && (!impl_->features.frameGeneration || !impl_->features.reflex)) {
        return makeError(err::UPSCALE_3, "frame generation needs DLSS-G and Reflex support");
    }
    if (framesShown > 1) setReflex(true);
    impl_->framesShown = framesShown;
    return {};
}
uint32_t Streamline::frameGeneration() const { return impl_->framesShown.load(); }
void Streamline::setReflex(bool on) {
    if (impl_->reflexOn.exchange(on) != on) ++impl_->reflexVersion;
}
bool Streamline::reflex() const { return impl_->reflexOn.load(); }

bool Streamline::optimalRenderSize(UpscaleQuality quality, uint32_t outputWidth, uint32_t outputHeight, uint32_t* width, uint32_t* height) {
    Impl& d = *impl_;
    if (!d.features.dlss || !d.slDLSSGetOptimalSettings) return false;
    sl::DLSSOptions options{};
    options.mode = toSl(quality);
    options.outputWidth = outputWidth;
    options.outputHeight = outputHeight;
    sl::DLSSOptimalSettings settings{};
    if (d.slDLSSGetOptimalSettings(options, settings) != sl::Result::eOk || settings.optimalRenderWidth == 0 || settings.optimalRenderHeight == 0) return false;
    *width = settings.optimalRenderWidth;
    *height = settings.optimalRenderHeight;
    return true;
}

void Streamline::sleep(uint64_t frame) {
    Impl& d = *impl_;
    if (!d.features.reflex) return;
    d.applyReflex();
    if (!d.reflexOn.load()) return;
    if (sl::FrameToken* t = d.token(frame)) d.slReflexSleep(*t);
}

void Streamline::marker(Marker marker, uint64_t frame) {
    Impl& d = *impl_;
    if (!d.features.reflex || !d.reflexOn.load() || !d.slPCLSetMarker) return;
    if (sl::FrameToken* t = d.token(frame)) d.slPCLSetMarker(static_cast<sl::PCLMarker>(marker), *t);
}

Result<void> Streamline::record(nvrhi::ICommandList* cmd, const FrameInputs& in) {
    Impl& d = *impl_;
    if (!d.attached || d.shuttingDown) return {};
    NOVA_ZONE("Streamline::record");
    d.applyReflex();
    sl::FrameToken* token = d.token(in.frame);
    if (!token) return makeError(err::UPSCALE_2, "slGetNewFrameToken failed");

    const UpscaleQuality quality = static_cast<UpscaleQuality>(d.quality.load());
    if (in.upscale && (!d.features.dlss || quality == UpscaleQuality::Off)) return makeError(err::UPSCALE_3, "DLSS is not active");
    if (in.denoise && (!in.upscale || !d.features.dlssRr)) return makeError(err::RENDER_4, "DLSS ray reconstruction is unavailable");
    const bool rr = in.denoise;
    const bool dlss = in.upscale && !rr;
    const uint32_t framesShown = d.framesShown.load();
    if (!validFrameCount(framesShown, maxGeneratedFrames())) return makeError(err::UPSCALE_3, "frame generation exceeds the reported GPU limit");

    auto check = [&](sl::Result r, const char* what) -> Result<void> {
        if (r == sl::Result::eOk) return {};
        return makeError(err::UPSCALE_2, std::format("{} failed: {}", what, streamlineResultName(static_cast<int>(r))));
    };
    auto native = [](nvrhi::ITexture* t) { return t ? t->getNativeObject(nvrhi::ObjectTypes::D3D12_Resource).pointer : nullptr; };

    // Options. DLSS-G needs the formats and sizes of the buffers it will be handed.
    if (dlss && (d.dlssQuality != static_cast<uint32_t>(quality) || d.dlssOutW != in.outputWidth || d.dlssOutH != in.outputHeight || d.dlssExposure != in.preExposure)) {
        sl::DLSSOptions options{};
        options.mode = toSl(quality);
        options.outputWidth = in.outputWidth;
        options.outputHeight = in.outputHeight;
        options.preExposure = in.preExposure;
        options.exposureScale = 1.0f;
        options.colorBuffersHDR = sl::Boolean::eTrue;
        options.useAutoExposure = sl::Boolean::eFalse;
        if (auto r = check(d.slDLSSSetOptions(d.viewport, options), "slDLSSSetOptions"); !r) return r;
        d.dlssQuality = static_cast<uint32_t>(quality);
        d.dlssOutW = in.outputWidth;
        d.dlssOutH = in.outputHeight;
        d.dlssExposure = in.preExposure;
    }
    if (rr) {
        // Ray reconstruction takes the camera matrices with its options, so they are set every frame.
        sl::DLSSDOptions options{};
        options.mode = toSl(quality);
        options.outputWidth = in.outputWidth;
        options.outputHeight = in.outputHeight;
        options.preExposure = in.preExposure;
        options.exposureScale = 1.0f;
        options.colorBuffersHDR = sl::Boolean::eTrue;
        options.normalRoughnessMode = sl::DLSSDNormalRoughnessMode::ePacked;
        setMatrix(options.worldToCameraView, in.worldToView);
        setMatrix(options.cameraViewToWorld, in.viewToWorld);
        if (auto r = check(d.slDLSSDSetOptions(d.viewport, options), "slDLSSDSetOptions"); !r) return r;
    }
    if (d.features.frameGeneration && (d.frameGenApplied != framesShown || d.frameGenW != in.outputWidth || d.frameGenH != in.outputHeight || d.frameGenUi != in.userInterface)) {
        sl::DLSSGOptions options{};
        options.mode = framesShown > 1 ? sl::DLSSGMode::eOn : sl::DLSSGMode::eOff;
        options.numFramesToGenerate = framesShown > 1 ? framesShown - 1 : 1;
        options.numBackBuffers = 3;
        options.colorWidth = in.outputWidth;
        options.colorHeight = in.outputHeight;
        options.mvecDepthWidth = in.renderWidth;
        options.mvecDepthHeight = in.renderHeight;
        auto format = [&](nvrhi::ITexture* t) -> uint32_t {
            auto* res = static_cast<ID3D12Resource*>(native(t));
            return res ? static_cast<uint32_t>(res->GetDesc().Format) : 0;
        };
        options.colorBufferFormat = format(in.hudless ? in.hudless : in.output);
        options.mvecBufferFormat = format(in.motion);
        options.depthBufferFormat = format(in.depth);
        options.hudLessBufferFormat = format(in.hudless);
        options.uiBufferFormat = format(in.ui);
        options.enableUserInterfaceRecomposition = in.userInterface ? sl::Boolean::eTrue : sl::Boolean::eFalse;
        if (auto r = check(d.slDLSSGSetOptions(d.viewport, options), "slDLSSGSetOptions"); !r) return r;
        d.frameGenApplied = framesShown;
        d.frameGenW = in.outputWidth;
        d.frameGenH = in.outputHeight;
        d.frameGenUi = in.userInterface;
    }

    // Constants: once per frame (the second call of a frame only adds tags).
    if (d.constantsFrame != in.frame) {
        sl::Constants c{};
        setMatrix(c.cameraViewToClip, in.viewToClip);
        setMatrix(c.clipToCameraView, in.clipToView);
        setMatrix(c.clipToPrevClip, in.clipToPrevClip);
        setMatrix(c.prevClipToClip, in.prevClipToClip);
        for (int r = 0; r < 4; ++r) c.clipToLensClip.row[r] = sl::float4(r == 0 ? 1.f : 0.f, r == 1 ? 1.f : 0.f, r == 2 ? 1.f : 0.f, r == 3 ? 1.f : 0.f);
        c.jitterOffset = sl::float2(in.jitter[0], in.jitter[1]);
        c.mvecScale = sl::float2(1.0f, 1.0f);   // uv-space motion vectors
        c.cameraPinholeOffset = sl::float2(0.0f, 0.0f);
        c.cameraPos = sl::float3(in.cameraPos[0], in.cameraPos[1], in.cameraPos[2]);
        c.cameraUp = sl::float3(in.cameraUp[0], in.cameraUp[1], in.cameraUp[2]);
        c.cameraRight = sl::float3(in.cameraRight[0], in.cameraRight[1], in.cameraRight[2]);
        c.cameraFwd = sl::float3(in.cameraFwd[0], in.cameraFwd[1], in.cameraFwd[2]);
        c.cameraNear = in.nearZ;
        c.cameraFar = in.farZ;
        c.cameraFOV = in.fovY;
        c.cameraAspectRatio = in.aspect;
        c.motionVectorsInvalidValue = sl::INVALID_FLOAT;
        c.depthInverted = sl::Boolean::eTrue;
        c.cameraMotionIncluded = sl::Boolean::eTrue;
        c.motionVectors3D = sl::Boolean::eFalse;
        c.reset = in.reset ? sl::Boolean::eTrue : sl::Boolean::eFalse;
        c.orthographicProjection = sl::Boolean::eFalse;
        c.motionVectorsDilated = sl::Boolean::eFalse;
        c.motionVectorsJittered = sl::Boolean::eFalse;
        if (auto r = check(d.slSetConstants(c, *token, d.viewport), "slSetConstants"); !r) return r;
        d.constantsFrame = in.frame;
    }

    // Resources: states first (Streamline records raw D3D12 commands and trusts the states we give it).
    if (in.color) cmd->setTextureState(in.color, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    if (in.depth) cmd->setTextureState(in.depth, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    if (in.motion) cmd->setTextureState(in.motion, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    if (rr) {
        for (nvrhi::ITexture* t : {in.diffuseAlbedo, in.specularAlbedo, in.normals})
            if (t) cmd->setTextureState(t, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    }
    if (in.output && (dlss || rr)) cmd->setTextureState(in.output, nvrhi::AllSubresources, nvrhi::ResourceStates::UnorderedAccess);
    if (in.hudless) cmd->setTextureState(in.hudless, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    if (in.ui) cmd->setTextureState(in.ui, nvrhi::AllSubresources, nvrhi::ResourceStates::ShaderResource);
    cmd->commitBarriers();

    ID3D12GraphicsCommandList* list = static_cast<ID3D12GraphicsCommandList*>(cmd->getNativeObject(nvrhi::ObjectTypes::D3D12_GraphicsCommandList).pointer);

    sl::Resource depth(sl::ResourceType::eTex2d, native(in.depth), kStateInput);
    sl::Resource motion(sl::ResourceType::eTex2d, native(in.motion), kStateInput);
    sl::Resource colorIn(sl::ResourceType::eTex2d, native(in.color), kStateInput);
    sl::Resource colorOut(sl::ResourceType::eTex2d, native(in.output), kStateUav);
    sl::Resource hudless(sl::ResourceType::eTex2d, native(in.hudless), kStateInput);
    sl::Resource ui(sl::ResourceType::eTex2d, native(in.ui), kStateInput);
    const sl::Extent renderExtent{0, 0, in.renderWidth, in.renderHeight};
    const sl::Extent outputExtent{0, 0, in.outputWidth, in.outputHeight};

    sl::Resource diffuseAlbedo(sl::ResourceType::eTex2d, native(in.diffuseAlbedo), kStateInput);
    sl::Resource specularAlbedo(sl::ResourceType::eTex2d, native(in.specularAlbedo), kStateInput);
    sl::Resource normals(sl::ResourceType::eTex2d, native(in.normals), kStateInput);
    sl::ResourceTag tags[10] = {
        sl::ResourceTag(&depth, sl::kBufferTypeDepth, sl::ResourceLifecycle::eValidUntilPresent, &renderExtent),
        sl::ResourceTag(&motion, sl::kBufferTypeMotionVectors, sl::ResourceLifecycle::eValidUntilPresent, &renderExtent),
    };
    uint32_t count = 2;
    if (rr) {
        tags[count++] = sl::ResourceTag(&colorIn, sl::kBufferTypeScalingInputColor, sl::ResourceLifecycle::eValidUntilEvaluate, &renderExtent);
        tags[count++] = sl::ResourceTag(&colorOut, sl::kBufferTypeScalingOutputColor, sl::ResourceLifecycle::eValidUntilEvaluate, &outputExtent);
        tags[count++] = sl::ResourceTag(&diffuseAlbedo, sl::kBufferTypeAlbedo, sl::ResourceLifecycle::eValidUntilEvaluate, &renderExtent);
        tags[count++] = sl::ResourceTag(&specularAlbedo, sl::kBufferTypeSpecularAlbedo, sl::ResourceLifecycle::eValidUntilEvaluate, &renderExtent);
        tags[count++] = sl::ResourceTag(&normals, sl::kBufferTypeNormalRoughness, sl::ResourceLifecycle::eValidUntilEvaluate, &renderExtent);
    }
    if (dlss) {
        tags[count++] = sl::ResourceTag(&colorIn, sl::kBufferTypeScalingInputColor, sl::ResourceLifecycle::eValidUntilEvaluate, &renderExtent);
        tags[count++] = sl::ResourceTag(&colorOut, sl::kBufferTypeScalingOutputColor, sl::ResourceLifecycle::eValidUntilEvaluate, &outputExtent);
    }
    if (framesShown > 1) {
        if (in.userInterface && in.hudless) tags[count++] = sl::ResourceTag(&hudless, sl::kBufferTypeHUDLessColor, sl::ResourceLifecycle::eValidUntilPresent, &outputExtent);
        if (in.userInterface && in.ui) tags[count++] = sl::ResourceTag(&ui, sl::kBufferTypeUIColorAndAlpha, sl::ResourceLifecycle::eValidUntilPresent, &outputExtent);
    }
    if (auto r = check(d.slSetTagForFrame(*token, d.viewport, tags, count, list), "slSetTagForFrame"); !r) return r;

    if (rr) {
        const sl::BaseStructure* inputs[] = {&d.viewport};
        if (auto r = check(d.slEvaluateFeature(sl::kFeatureDLSS_RR, *token, inputs, 1, list), "slEvaluateFeature(DLSS-RR)"); !r) return r;
    }
    if (dlss) {
        const sl::BaseStructure* inputs[] = {&d.viewport};
        if (auto r = check(d.slEvaluateFeature(sl::kFeatureDLSS, *token, inputs, 1, list), "slEvaluateFeature(DLSS)"); !r) return r;
    }
    return {};
}

const Error& Streamline::presentationError() const { return impl_->presentationError; }

void Streamline::preparePresent() {
    Impl& d = *impl_;
    if (d.shuttingDown || d.framesShown.load() != 1 || d.frameGenApplied == 0xffffffffu || d.frameGenApplied <= 1) return;
    sl::DLSSGOptions options{};
    options.mode = sl::DLSSGMode::eOff;
    if (d.slDLSSGSetOptions(d.viewport, options) == sl::Result::eOk) d.frameGenApplied = 1;
    else d.presentationError = makeError(err::UPSCALE_2, "slDLSSGSetOptions(off) failed");
}

FrameGenerationState Streamline::frameGenerationState() {
    Impl& d = *impl_;
    FrameGenerationState out;
    if (!d.features.frameGeneration || !d.slDLSSGGetState) return out;
    sl::DLSSGState state{};
    sl::DLSSGOptions options{};
    const bool active = !d.shuttingDown && d.frameGenApplied != 0xffffffffu && d.frameGenApplied > 1;
    options.mode = active ? sl::DLSSGMode::eOn : sl::DLSSGMode::eOff;
    if (d.slDLSSGGetState(d.viewport, state, &options) != sl::Result::eOk) {
        if (active) d.presentationError = makeError(err::UPSCALE_2, "slDLSSGGetState failed");
        return out;
    }
    if (active && state.status != sl::DLSSGStatus::eOk) {
        d.presentationError = makeError(err::UPSCALE_2, std::format("DLSS-G failed with status bits 0x{:x}", static_cast<uint32_t>(state.status)));
    }
    out.valid = true;
    out.status = static_cast<uint32_t>(state.status);
    out.framesPresented = state.numFramesActuallyPresented;
    out.maxFrames = state.numFramesToGenerateMax;
    if (d.maxFrames.load() != state.numFramesToGenerateMax && state.numFramesToGenerateMax > 0) {
        // Known after the first present (the query belongs on the present thread, which calls this): used from the next frame on.
        d.maxFrames = state.numFramesToGenerateMax;
        log::info("streamline", "frame generation: up to {} generated frame(s) per rendered frame ({}x)", d.maxFrames.load(), d.maxFrames.load() + 1);
    }
    return out;
}

LatencyReport Streamline::latency() {
    Impl& d = *impl_;
    LatencyReport out;
    if (!d.features.reflex || !d.slReflexGetState) return out;
    static sl::ReflexState state;   // 64 reports: too large for the stack
    state = sl::ReflexState{};
    if (d.slReflexGetState(state) != sl::Result::eOk || !state.latencyReportAvailable) return out;
    double sum = 0, submit = 0, gpu = 0;
    int n = 0;
    for (int i = sl::kReflexFrameReportCount - 1; i >= 0 && n < 16; --i) {
        const sl::ReflexReport& rep = state.frameReport[i];
        if (rep.simStartTime == 0 || rep.gpuRenderEndTime <= rep.simStartTime || rep.renderSubmitEndTime <= rep.renderSubmitStartTime) continue;
        sum += static_cast<double>(rep.gpuRenderEndTime - rep.simStartTime) * 0.001;
        submit += static_cast<double>(rep.renderSubmitEndTime - rep.renderSubmitStartTime) * 0.001;
        gpu += static_cast<double>(rep.gpuFrameTimeUs) * 0.001;
        ++n;
    }
    if (n == 0) return out;
    out.valid = true;
    out.simToGpuEndMs = sum / n;
    out.renderSubmitMs = submit / n;
    out.gpuFrameMs = gpu / n;
    return out;
}

void Streamline::beginShutdown() {
    Impl& d = *impl_;
    if (!d.attached || d.shuttingDown) return;
    d.shuttingDown = true;
    if (d.features.frameGeneration && d.slDLSSGSetOptions && d.frameGenApplied != 0xffffffffu && d.frameGenApplied > 1) {
        sl::DLSSGOptions options{};
        options.mode = sl::DLSSGMode::eOff;
        d.slDLSSGSetOptions(d.viewport, options);
    }
}

}  // namespace nova::render
