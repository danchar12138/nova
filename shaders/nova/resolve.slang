// Visibility-buffer resolve: one thread per pixel reads (instance, triangle), rebuilds perspective-correct barycentrics
// and their screen-space derivatives analytically, evaluates the material and lights, and writes exposed HDR radiance.
import nova.common;
#ifdef NOVA_COVERAGE
import nova.coverage;
import nova.haze;
#endif
import nova.pbr;
import nova.envlight;
import nova.shadowdata;
import nova.lighting;
import nova.lightshadow;
import nova.ddgidata;
import nova.decals;
import nova.ssr;
import nova.vgeo;
import nova.surface;
import nova.hybrid;
import nova.restirgi;
import nova.caustic;
#ifdef NOVA_RT
import nova.rtscene;
import nova.rtreflect;
#if defined(NOVA_COVERAGE) && !defined(NOVA_RASTER)
import nova.restirdata;
#endif
import nova.ptcore;
import nova.rcache;
#endif

/// Light in a head of hair scatters between the fibres many times (the golden color of blond and brown hair is the sum of those bounces): the hair's paths of the path
/// tracer use at least this many bounces whatever `renderer.pt.bounces` is .
static const uint kPtHairMinBounces = 8u;
/// Minimum bounces of traced skin/eye camera paths: four is insufficient for the eye caustic; five passes Q-Skin at a 255-sample accumulation cap.
static const uint kPtSkinMinBounces = 5u;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
#ifdef NOVA_COVERAGE
    DescriptorHandle<StructuredBuffer<CoverageSample>> coverage;
#else
    DescriptorHandle<Texture2D<uint2>> visibility;
#endif
#ifdef NOVA_COVERAGE
    // Tagged descriptor. Direct HDR UAV or a table of color UAVs followed by earlier motion UAVs.
    // Both use the same 128-byte parameter block and compiled shader.
    uint2 output;
#else
    DescriptorHandle<RWTexture2D<float4>> output;
#endif
    DescriptorHandle<RWTexture2D<float2>> motion;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<Texture2D<float4>> ao;   // GTAO result (x = visibility)
#ifdef NOVA_RT
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
#else
    uint2 tlas;
#endif
    uint flags;   // bit 8: screen space subsurface scattering of skin (nova/sss; rasterizer and hybrid), bit 7: path tracing (mode=pt: the indirect light and the reflections are multi bounce paths, nova/ptcore), bit 6: ray traced diffuse global illumination on (hybrid), bit 5: ray traced ambient occlusion on (hybrid), bit 0: ambient occlusion on, bit 1: ray traced reflections on, bit 2: ray traced local light shadows on, bit 3: ray traced sun shadows on, bit 4: screen space reflections on
    float aoPower;
#ifdef NOVA_MIRROR_LAYER
    DescriptorHandle<StructuredBuffer<uint>> mirrorMotion;
#elif defined(NOVA_MIRROR_MOTION)
    DescriptorHandle<RWTexture2D<float2>> mirrorMotion; // point TAA only, shares the spatial projection slot
#else
    uint2 projection; // spatial shading ordinal and count (coverage gets the ordinal from the mask)
#endif
};
ConstantBuffer<Params> p : register(b0);

// FrameData already owns the render dimensions. Keep the parameter block at 128 bytes.
uint2 renderSize() { return uint2(p.frame[0].screen.xy); }

// Compile time variants of the mode (Renderer.resolvePipelineFor): the pass is one of the heaviest of the frame, and a kernel pays the registers of its largest path, so
// a mode only compiles what it can run. NOVA_RASTER: the rasterizer (no denoiser table, no path tracing, no ray traced diffuse GI or AO, no radiance cache);
// NOVA_NO_PT: raster and hybrid (everything but the multi bounce paths of mode=pt).
#ifdef NOVA_RT
RcView makeRcView()
{
#ifdef NOVA_RASTER
    return rcViewFromTable(kRcNone);
#else
    return rcViewFromTable(p.env[0].rcache);
#endif
}
#endif

/// The hybrid table of the denoiser inputs (nova/hybrid): kInvalid in the rasterizer.
uint hybridTableOf()
{
#ifdef NOVA_RASTER
    return kInvalid;
#else
    return p.env[0].hybrid;
#endif
}

// Exclude unreachable path integrators before Slang inlines them, not after code generation.
#if !defined(NOVA_RASTER) && !defined(NOVA_NO_PT)
#define NOVA_RESOLVE_PT
#endif

/// Path tracing (mode=pt): the indirect light and the reflections are multi bounce paths.
bool pathTracingOn()
{
#ifndef NOVA_RESOLVE_PT
    return false;
#else
    return (p.flags & 128u) != 0;
#endif
}

/// Screen space subsurface scattering for primary skin surfaces.
bool sssPossible()
{
#ifdef NOVA_NO_SKIN
    return false;
#else
    return (p.flags & 256u) != 0;
#endif
}

/// Exclude the large candidate lists of traceLocalShadows when no local lights cast ray traced shadows.
bool localShadowsPossible()
{
#ifdef NOVA_NO_LOCAL_SHADOW
    return false;
#else
    return true;
#endif
}

/// Screen space reflections for the current draw.
bool ssrPossible()
{
#ifdef NOVA_NO_SSR
    return false;
#else
    return (p.flags & 16u) != 0;
#endif
}

bool causticMapPossible()
{
#ifdef NOVA_NO_CAUSTIC
    return false;
#else
    return p.env[0].caustic != kInvalid;
#endif
}

/// Ray traced diffuse global illumination (hybrid and pt) and ray traced ambient occlusion (hybrid): not in the rasterizer.
bool rtGiOn()
{
#ifdef NOVA_RASTER
    return false;
#else
    return (p.flags & 64u) != 0;
#endif
}

bool rtAoOn()
{
#ifdef NOVA_RASTER
    return false;
#else
    return (p.flags & 32u) != 0;
#endif
}

// Shared by the lighting and its diagnostic view. Values above 1 mean there is no separate AO term.
float ambientVisibility(uint2 pixel, uint frameIndex, float3 position, float3 normal, float3 geometricNormal)
{
    float aoValue = 2.0;   // above 1: no occlusion term yet
    if ((p.flags & 1u) != 0)
    {
        Texture2D<float4> aoTex = p.ao;
        aoValue = aoTex.Load(int3(pixel, 0)).x;
    }
#ifdef NOVA_RT
    if (rtAoOn())
    {
        // Ray traced ambient occlusion: one cosine weighted ray per pixel (the denoiser resolves the noise).
        RtScene aoScene;
        aoScene.instances = p.instances; aoScene.materials = p.materials; aoScene.lights = p.lights; aoScene.env = p.env; aoScene.tlas = p.tlas; aoScene.linearClamp = p.linearClamp;
        Rng aoRng = makeRng(pixel, frameIndex * 11u + 5u);
        float3 at, ab;
        orthonormalBasis(normal, at, ab);
        float3 ch = cosineHemisphere(float2(nextFloat(aoRng), nextFloat(aoRng)));
        float3 adir = at * ch.x + ab * ch.y + normal * ch.z;
        bool blocked = dot(adir, geometricNormal) > 0.0 && occludedMask(aoScene, offsetOrigin(position, geometricNormal), adir, p.env[0].aoRadius, 2u, aoRng);
        aoValue = blocked ? 0.0 : 1.0;
    }
#endif
    return aoValue;
}

/// The targets of the screen space subsurface scattering (nova/sss), reached through EnvData (this block is at the size limit of a parameter block).
RWTexture2D<float4> sssTarget0() { return DescriptorHandle<RWTexture2D<float4>>(uint2(p.env[0].sss0, 0)); }
RWTexture2D<float4> sssTarget1() { return DescriptorHandle<RWTexture2D<float4>>(uint2(p.env[0].sss1, 0)); }

/// Traced hair of the rasterizer and the hybrid renderer (renderer.hairTracing; a pipeline without NOVA_HAIR_TRACE is for a scene without hair or with the setting off). flags bit 9
/// (512): on, bit 10 (1024): the frame writes the right half of the accumulation texture, bit 11 (2048): history invalid, bits 16..23: frames of the average.
bool hairTraceOn()
{
#ifdef NOVA_HAIR_TRACE
    return (p.flags & 512u) != 0;
#else
    return false;
#endif
}

bool skinTraceOn()
{
#ifdef NOVA_SKIN_TRACE
    return (p.flags & 4096u) != 0;
#else
    return false;
#endif
}

#ifdef NOVA_TRACE_ACCUM
RWTexture2D<float4> hairHistoryTexture() { return DescriptorHandle<RWTexture2D<float4>>(uint2(p.env[0].hairHistory, 0)); }

/// Store scene radiance before exposure, including frames reused by hairCarry.
/// Averages the traced radiance of a hair pixel over frames: the history (rgb, count * 65536 + view distance in mm) of the pixel this one was at last frame is blended in
/// with the weight 1 / count while its view distance agrees. Strands are thin: the denoisers would average them with their surroundings, this keeps the structure.
float3 hairAccumulate(uint2 id, float3 radiance, float viewZ, float2 motionUv)
{
    RWTexture2D<float4> h = hairHistoryTexture();
    uint w = renderSize().x;
    bool right = (p.flags & 1024u) != 0;
    uint cur = right ? w : 0u;
    uint prev = right ? 0u : w;
    float z = abs(viewZ);
    float cap = float(max((p.flags >> 16) & 255u, 1u));
    float count = 1.0;
    float3 result = radiance;
    if ((p.flags & 2048u) == 0)
    {
        int2 q = int2(floor(float2(id) + 0.5 + motionUv * float2(renderSize())));
        if (all(q >= int2(0, 0)) && all(q < int2(renderSize())))
        {
            float4 old = h[uint2(prev + uint(q.x), uint(q.y))];
            float oldCount = floor(old.a / 65536.0);
            float oldZ = (old.a - oldCount * 65536.0) * 0.001;
            if (oldCount > 0.0 && abs(oldZ - z) <= 0.003 + 0.01 * z)
            {
                count = min(oldCount + 1.0, cap);
                result = lerp(old.rgb, radiance, 1.0 / count);
            }
        }
    }
    h[uint2(cur + id.x, id.y)] = float4(result, count * 65536.0 + min(round(z * 1000.0), 65535.0));
    return result;
}

#ifdef NOVA_TRACE_BUDGET
/// Share of pixels traced per frame (renderer.hairTracing budget): flags bits 24..27 hold the stride - 1. A block of 8 x 4 pixels (one wave: the pixels that skip cost nothing)
/// is traced once in `stride` frames, staggered by a hash of the block; blocks that move more than a pixel are traced twice as often.
bool hairTraceSelected(uint2 id, uint frameIndex, float2 motionUv)
{
    uint stride = ((p.flags >> 24) & 15u) + 1u;
    if (stride <= 1u)
        return true;
    uint2 b = id / uint2(8u, 4u);
    uint phase = ((b.x * 73856093u) ^ (b.y * 19349663u)) >> 8;
    float2 m = motionUv * float2(renderSize());
    uint k = dot(m, m) > 1.0 ? max(stride / 2u, 1u) : stride;
    return ((frameIndex + phase) % k) == 0u;
}

/// A pixel that is not traced this frame keeps the average of the pixel it was at last frame (same count, new view distance); false when there is no usable history
/// (a disocclusion, a reset, the border): such a pixel is traced whatever the stride is.
bool hairCarry(uint2 id, float viewZ, float2 motionUv, out float3 result)
{
    result = float3(0, 0, 0);
    if ((p.flags & 2048u) != 0)
        return false;
    RWTexture2D<float4> h = hairHistoryTexture();
    uint w = renderSize().x;
    bool right = (p.flags & 1024u) != 0;
    uint cur = right ? w : 0u;
    uint prev = right ? 0u : w;
    float z = abs(viewZ);
    int2 q = int2(floor(float2(id) + 0.5 + motionUv * float2(renderSize())));
    if (any(q < int2(0, 0)) || any(q >= int2(renderSize())))
        return false;
    float4 old = h[uint2(prev + uint(q.x), uint(q.y))];
    float oldCount = floor(old.a / 65536.0);
    float oldZ = (old.a - oldCount * 65536.0) * 0.001;
    if (oldCount <= 0.0 || abs(oldZ - z) > 0.003 + 0.01 * z)
        return false;
    h[uint2(cur + id.x, id.y)] = float4(old.rgb, oldCount * 65536.0 + min(round(z * 1000.0), 65535.0));
    result = old.rgb;
    return true;
}
#endif
#endif

/// ReSTIR GI (nova/restirgi): marks the pixel as having no sample (the passes after the resolve skip it).
void giWriteEmpty(uint table, uint2 id)
{
    RWStructuredBuffer<uint4> resB = DescriptorHandle<RWStructuredBuffer<uint4>>(uint2(hybridSlot(table, kHybridGiReservoirs), 0));
    RWStructuredBuffer<uint4> geoB = DescriptorHandle<RWStructuredBuffer<uint4>>(uint2(hybridSlot(table, kHybridGiReceivers), 0));
    uint index = id.y * renderSize().x + id.x;
    giStore(resB, index, giEmpty());
    GiGeo g;
    g.pos = float3(0, 0, 0); g.n = float3(0, 0, 1); g.init = float3(0, 0, 0); g.scale = float3(0, 0, 0); g.valid = 0u;
    giStoreGeo(geoB, index, g);
}

/// Pixels the denoiser must leave alone (sky, unlit, debug views): no signal, nothing to reproject, view z at infinity.
void hybridWriteEmpty(uint table, uint2 id)
{
    if (hybridSlot(table, kHybridGiReservoirs) != kInvalid)
        giWriteEmpty(table, id);
    hybridUav(table, kHybridDiffuseSignal)[id] = float4(0, 0, 0, 1);
    hybridUav(table, kHybridSpecularSignal)[id] = float4(0, 0, 0, 1);
    hybridUav(table, kHybridNormalRoughness)[id] = nrdPackNormalRoughness(float3(0, 0, 1), 1.0);
    hybridUav(table, kHybridViewZ)[id] = float4(1e30, 0, 0, 0);
    hybridUav(table, kHybridDiffuseFactor)[id] = float4(0, 0, 0, 0);
    hybridUav(table, kHybridSpecularFactor)[id] = float4(0, 0, 0, 0);
    hybridUav(table, kHybridEmission)[id] = float4(0, 0, 0, 0);
    hybridUav(table, kHybridGuideNormal)[id] = float4(0, 0, 1, 1);
}

void resolveSample(uint3 id, bool owner, out bool denoise, uint2 projection, FrameData f, uint2 vis, float2 pixelNdc, out float4 radiance, out float2 velocity, out float axialDepth)
{
    denoise = false;
    axialDepth = 0;
    velocity = 0;
#ifdef NOVA_MIRROR_MOTION
#ifdef NOVA_MIRROR_LAYER
    RWTexture2D<float2> mirrorVelocity = DescriptorHandle<RWTexture2D<float2>>(uint2(p.mirrorMotion[0],0));
    RWTexture2D<float4> mirrorLayer = DescriptorHandle<RWTexture2D<float4>>(uint2(p.mirrorMotion[1],0));
    mirrorLayer[id.xy] = 0;
#else
    RWTexture2D<float2> mirrorVelocity = p.mirrorMotion;
#endif
    mirrorVelocity[id.xy] = 0;
#endif
    uint hy = hybridTableOf();
    bool sigma = false;
    bool spatialGuide = false;
#ifndef NOVA_RASTER
    if (hy != kInvalid)
    {
        sigma = owner && hybridSlot(hy, kHybridPenumbra) != kInvalid;
        spatialGuide = hybridSlot(hy, kHybridReflectionGuide) == 1u;
    }
    if (sigma)
    {
        // Early returns (sky, unlit, custom shading) must not inherit a prior receiver.
        hybridUav(hy, kHybridPenumbra)[id.xy] = float4(65504, 0, 0, 0);
        hybridUav(hy, kHybridSun)[id.xy] = 0;
    }
#endif
#ifdef NOVA_TRACE_ACCUM
    if (hairTraceOn() || skinTraceOn())
        hairHistoryTexture()[uint2(((p.flags & 1024u) != 0 ? renderSize().x : 0u) + id.x, id.y)] = float4(0, 0, 0, 0);   // pixels that are not hair leave no history
#endif
    float exposure = sceneExposure(f, p.exposureState);
#ifdef NOVA_LOOK_DATA
    uint3 packed = uint3(0, 0, 0);
    if (vis.x != 0)
    {
        SurfaceSample data = evalSurface(vis, id.xy, f, pixelNdc, p.instances, p.materials, p.env[0].virtualGeometry, p.env[0].decals);
        uint dataView = f.flags & 63u;
        if (dataView == 1)
        {
            // Axial meters; zero means no surface. Blue zero means AO disabled, not fully occluded.
            float z = abs(mul(f.view, float4(data.position, 1.0)).z);
            uint depth = 1u + uint(round(65534.0 * saturate(log2(1.0 + z) / 16.0)));
            Texture2D<float4> aoTex = p.ao;
            uint ao = (p.flags & 1u) != 0 ? 1u + uint(round(saturate(aoTex.Load(int3(id.xy, 0)).x) * 254.0)) : 0u;
            packed = uint3(depth & 255u, depth >> 8, ao);
        }
        else
        {
            uint v = dataView == 2 ? (vis.x < 0x1000000u ? vis.x : 0u) : data.materialIndex + 1u;
            packed = uint3(v & 255u, (v >> 8) & 255u, (v >> 16) & 255u);
        }
    }
    radiance = float4(float3(packed) / 255.0, 1.0);
    return;
#endif
    float3 viewRay = cameraRayDirection(f, pixelNdc);

    if (vis.x == 0)
    {
#ifdef NOVA_COVERAGE
        // Atmospheric sky integrates only uncovered samples after resolve. Preserve sky motion.
        if ((p.flags & 16384u) != 0)
        {
            if (owner && hy != kInvalid) hybridWriteEmpty(hy, id.xy);
            radiance = 0;
            velocity = motionVector(f, pixelNdc, mul(f.prevViewProj, float4(viewRay, 0.0)));
            return;
        }
#endif
        // Sky: the scene background color, or the environment map; black when neither is set (as in Three.js).
        EnvData skyEnv = p.env[0];
        float3 sky = f.background.a > 1.5 && skyEnv.present != 0 ? envSpecular(skyEnv, viewRay, 0.0)
                   : f.background.a > 0.0 ? f.background.rgb : float3(0.0, 0.0, 0.0);
        radiance = float4(sky * exposure, 1.0);
        velocity = motionVector(f, pixelNdc, mul(f.prevViewProj, float4(viewRay, 0.0)));
        if (owner && hy != kInvalid)
            hybridWriteEmpty(hy, id.xy);
        return;
    }

    SurfaceSample ss = evalSurface(vis, id.xy, f, pixelNdc, p.instances, p.materials, p.env[0].virtualGeometry, p.env[0].decals, projection.y > 1u ? residualPixelVariance(f) : 1.0);
    float3 position = ss.position;
    axialDepth = -mul(f.view, float4(position, 1.0)).z;
    float3 viewDir = ss.viewDir;
    float3 n = ss.s.normal;
    float3 geometricNormal = ss.s.geometricNormal;
    float3 emission = ss.s.emission;
    float roughness = ss.s.roughness;
    float metalness = ss.s.metalness;
    float occlusion = ss.s.occlusion;
    float2 uv = ss.uv;
    float4 base = float4(ss.s.baseColor, ss.s.opacity);
    float2 motionUv = ss.motion;
    velocity = motionUv;

    // Debug views (Renderer.debugView): 1 normal, 2 base color, 3 roughness/metalness/occlusion, 4 world position, 5 uv, 6 instance, 7 triangle, 8 geometric normal, 9-11 gi / gi coverage / ao, 12 emission, 13 depth, 14 motion, 15 decals, 16 roughness, 17 metalness, 18 occlusion, 19 opacity (indices of DEBUG_VIEWS in renderer.ts).
    uint view = f.flags & 63u;
    if (view != 0)
    {
        float3 c = float3(0, 0, 0);
        if (view == 1) c = n * 0.5 + 0.5;
        else if (view == 2) c = base.rgb;
        else if (view == 3) c = float3(roughness, metalness, occlusion);
        else if (view == 4) c = frac(position);
        else if (view == 5) c = float3(frac(uv), 0);
        else if (view == 6) c = float3(frac(sin(float(vis.x) * float3(12.9898, 78.233, 37.719)) * 43758.5453));
        else if (view == 7) c = float3(frac(sin(float(vis.y) * float3(12.9898, 78.233, 37.719)) * 43758.5453));
        else if (view == 8) c = geometricNormal * 0.5 + 0.5;
        else if (view == 12) c = emission;
        else if (view == 13) c = float3(1.0 - exp(-length(f.cameraPosition.xyz - position) / 40.0), 0, 0) + float3(0, 0.5 * frac(length(f.cameraPosition.xyz - position)), 0);
        else if (view == 14) c = float3(motionUv * float2(1, -1) * 60.0 + 0.5, 0.5);
        else if (view == 15)
        {
            uint n = p.env[0].decals != kInvalid ? decalTileCount(p.env[0].decals, id.xy) : 0;
            c = n == 0 ? float3(0, 0, 0) : lerp(float3(0, 0.3, 1), float3(1, 0.2, 0), saturate(float(n - 1) / 7.0));
        }
        else if (view == 16) c = roughness.xxx;
        else if (view == 17) c = metalness.xxx;
        else if (view == 18) c = occlusion.xxx;
        else if (view == 19) c = base.a.xxx;
        else if (view == 11)
        {
            float visibility = ambientVisibility(id.xy, f.frameIndex, position, n, geometricNormal);
            c = saturate(visibility).xxx / max(exposure, 1e-9);
        }
        else if (view == 9 || view == 10)
        {
            // 9: diffuse indirect light from the probes (white surface), 10: probe coverage.
            StructuredBuffer<DdgiData> ddgiBuffer = DescriptorHandle<StructuredBuffer<DdgiData>>(uint2(p.env[0].ddgi, 0));
            DdgiData dd = ddgiBuffer[0];
            float4 gi = dd.head.x != 0 ? ddgiIrradiance(dd, position, n, viewDir) : float4(0, 0, 0, 0);
            c = view == 9 ? gi.rgb * 3.14159 : gi.aaa / max(exposure, 1e-9);
        }
        radiance = float4(c * exposure, 1.0);
        if (owner && hy != kInvalid)
            hybridWriteEmpty(hy, id.xy);
        return;
    }
    if ((ss.materialFlags & 2u) != 0)
    {
        radiance = float4(emission * exposure, 1.0);
        if (owner && hy != kInvalid)
            hybridWriteEmpty(hy, id.xy);
        return;
    }

    Surface s = ss.s;
#ifdef NOVA_CLAY
    s.baseColor = float3(0.18, 0.18, 0.18);
#endif
    // Skin: the irradiance is blurred by the screen space subsurface scattering pass (the wrap approximation of nova/pbr is off then).
    bool sssSkin = sssPossible() && s.model == kModelSkin && s.subsurface > 0.0 && s.transmission <= 0.0;
    // Traced skin (renderer.hairTracing.skin): the camera path of the path tracer with its random walk through the skin, averaged over frames, instead of the blur.
    bool skinTraceThis = skinTraceOn() && ((s.model == kModelSkin && s.transmission <= 0.0) || isEyeModel(s.model));
    if (skinTraceThis)
        sssSkin = false;
    if (sssSkin)
        s.modelParams.z = 1.0;
    // Path tracing (mode=pt) samples the fibre BSDF itself at the first vertex of hair (ptHairSample): the analytic multiple scattering term is off.
    // The rasterizer and the hybrid renderer do the same with accumulation (renderer.hairTracing): hairTraceThis.
    bool hairTraceThis = hairTraceOn() && (p.flags & 2u) != 0 && isHairModel(s.model);
    bool hairTraced = (pathTracingOn() && (p.flags & 2u) != 0 && isHairModel(s.model)) || hairTraceThis;
    if (hairTraced)
        s.modelParams.z = 1.0;

#if defined(NOVA_RT) && (defined(NOVA_SKIN_TRACE) || defined(NOVA_TRACE_BUDGET))
    float3 ksCarried = float3(0, 0, 0);
    bool ksCarry = false;
#ifdef NOVA_TRACE_BUDGET
    if ((skinTraceThis || hairTraceThis) && !hairTraceSelected(id.xy, f.frameIndex, motionUv))
        ksCarry = hairCarry(id.xy, mul(f.view, float4(position, 1.0)).z, motionUv, ksCarried);
#endif
    if (skinTraceThis || ksCarry)
    {
        float ksViewZ = mul(f.view, float4(position, 1.0)).z;
        float3 ksColor = ksCarried;
        if (!ksCarry)
        {
            RtScene ks;
            ks.instances = p.instances; ks.materials = p.materials; ks.lights = p.lights; ks.env = p.env; ks.tlas = p.tlas; ks.linearClamp = p.linearClamp;
            Texture2D<float4> ksDfg = p.dfg;
            SamplerState ksSampler = p.linearClamp;
            Rng ksRng = makeRng(id.xy, f.frameIndex * 17u + 13u);
            float ksFirst;
            float3 ksRadiance = ptClampFireflies(ptPath(ks, cameraRayOrigin(f, pixelNdc), -viewDir, ksRng, f, max(p.env[0].ptBounces, kPtSkinMinBounces), true, ksDfg, ksSampler, makeRcView(), ksFirst), f);
            ksColor = hairAccumulate(id.xy, ksRadiance, ksViewZ, motionUv);
        }
        ksColor *= exposure;
        if (owner && hy != kInvalid)
        {
            if (hybridSlot(hy, kHybridGiReservoirs) != kInvalid)
                giWriteEmpty(hy, id.xy);
            denoise = true;
            float3 ksFactor = hybridFactor(s.baseColor);
            hybridUav(hy, kHybridDiffuseSignal)[id.xy] = nrdPackSignal(float3(0, 0, 0), 0.05);
            hybridUav(hy, kHybridSpecularSignal)[id.xy] = nrdPackSignal(float3(0, 0, 0), 0.05);
            hybridUav(hy, kHybridNormalRoughness)[id.xy] = nrdPackNormalRoughness(s.normal, s.roughness);
            hybridUav(hy, kHybridViewZ)[id.xy] = float4(ksViewZ, 0, 0, 0);
            hybridUav(hy, kHybridDiffuseFactor)[id.xy] = float4(ksFactor, 0);
            hybridUav(hy, kHybridSpecularFactor)[id.xy] = float4(1, 1, 1, 0);
            hybridUav(hy, kHybridEmission)[id.xy] = float4(ksColor, 0);
            hybridUav(hy, kHybridGuideNormal)[id.xy] = float4(s.normal, s.roughness);
        }
        radiance = float4(ksColor, 1.0);
        return;
    }
#endif

#if defined(NOVA_RT) && !defined(NOVA_RASTER) && !defined(NOVA_NO_GLASS)
    if (hy != kInvalid && s.transmission > 0.0)
    {
        // Follow the complete transmissive camera path before evaluating the opaque AO, shadows, reflection, and GI signals.
        RtScene ts;
        ts.instances = p.instances; ts.materials = p.materials; ts.lights = p.lights; ts.env = p.env; ts.tlas = p.tlas; ts.linearClamp = p.linearClamp;
        Texture2D<float4> tsDfg = p.dfg;
        SamplerState tsSampler = p.linearClamp;
        Rng tsRng = makeRng(id.xy, f.frameIndex * 29u + 3u);
        float tsFirst;
        float3 glassRadiance = ptClampFireflies(ptPath(ts, cameraRayOrigin(f, pixelNdc), -viewDir, tsRng, f, p.env[0].ptBounces + 3u, true, tsDfg, tsSampler, makeRcView(), tsFirst), f);
        if (!owner) { radiance = float4(glassRadiance * exposure, 1); return; }
        if (hybridSlot(hy, kHybridGiReservoirs) != kInvalid)
            giWriteEmpty(hy, id.xy);
        float viewZ = mul(f.view, float4(position, 1.0)).z;
        denoise = true;
        float3 specular = glassRadiance;
        hybridUav(hy, kHybridDiffuseSignal)[id.xy] = nrdPackSignal(float3(0), 0.05);
        hybridUav(hy, kHybridSpecularSignal)[id.xy] = nrdPackSignal(specular, nrdNormHitDist(1e4, viewZ, s.roughness));
        hybridUav(hy, kHybridNormalRoughness)[id.xy] = nrdPackNormalRoughness(s.normal, s.roughness);
        hybridUav(hy, kHybridViewZ)[id.xy] = float4(viewZ, 0, 0, 0);
        hybridUav(hy, kHybridDiffuseFactor)[id.xy] = float4(1, 1, 1, 0);
        hybridUav(hy, kHybridSpecularFactor)[id.xy] = float4(1, 1, 1, 0);
        hybridUav(hy, kHybridEmission)[id.xy] = float4(nrdExcess(specular, float3(1)) * exposure, 0);
        hybridUav(hy, kHybridGuideNormal)[id.xy] = float4(s.normal, s.roughness);
        radiance = float4(specular * exposure, 1);
        return;
    }
#endif

    float aoValue = ambientVisibility(id.xy, f.frameIndex, position, s.normal, geometricNormal);
    if (aoValue <= 1.0)
    {
        float ao = pow(max(aoValue, 1e-3), p.aoPower);
        // Multi bounce approximation (Jimenez et al.): bright surfaces receive light bounced between the occluders.
        float albedo = luminance(s.baseColor);
        float ga = 2.0404 * albedo - 0.3324, gb = -4.7951 * albedo + 0.6417, gc = 2.7552 * albedo + 0.6903;
        s.occlusion *= max(ao, ((ao * ga + gb) * ao + gc) * ao);
    }
    float4 reflection = 0, coatReflection = 0;
    float3 coatNormal = dot(s.coatNormal, s.coatNormal) > 0.0 ? s.coatNormal : s.normal;
    float coatDistance = 1e4;
    bool coatTraced = false;
    bool exactReflections = false;
    LocalShadowSet lightShadow = emptyShadowSet();
    bool reconstructSun = sigma && !sssSkin && !hairTraced;
    float sunRay = -1.0, penumbra = 65504.0, mapVisibility = 1.0;
    float reflectionDistance = 1e4;
#ifdef NOVA_RT
    if ((p.flags & 12u) != 0)
    {
        RtScene shadowScene;
        shadowScene.instances = p.instances;
        shadowScene.materials = p.materials;
        shadowScene.lights = p.lights;
        shadowScene.env = p.env;
        shadowScene.tlas = p.tlas;
        shadowScene.linearClamp = p.linearClamp;
        if (localShadowsPossible() && (p.flags & 4u) != 0 && (ss.instanceFlags & kInstanceSkipLocalShadow) == 0)
            lightShadow = traceLocalShadows(shadowScene, position, geometricNormal, s.normal, id.xy, f, s.model == kModelLeaf, projection.x);
        if ((p.flags & 8u) != 0 && f.sunRadiance.w > 0.0 && (ss.instanceFlags & kInstanceReceiveShadow) != 0)
        {
            if (isHairModel(s.model))
            {
                // A fibre does not shadow itself: the ray starts outside its cylinder (nova/rtscene hairRayOrigin).
                float3 hairOrigin = hairRayOrigin(position, s.tangent, s.modelParams.w, f.sunDirection.xyz);
                sunRay = traceSunShadowSample(shadowScene, hairOrigin, normalize(hairOrigin - position), id.xy, f, penumbra, projection.x, reconstructSun);
            }
            else
                sunRay = traceSunShadowSample(shadowScene, position, sunOffsetNormal(s, f.sunDirection.xyz), id.xy, f, penumbra, projection.x, reconstructSun);
            // Casters outside the acceleration structure (Mesh.traced = false: vegetation) are only in the cascaded shadow maps, which then
            // hold nothing else (ShadowData is empty when the maps are off): the sun is visible when both agree.
            ShadowData sd = p.shadow[0];
            if ((sigma || sunRay > 0.0) && sd.count != 0)
                mapVisibility = sunShadowLite(p.shadow, position, sunOffsetNormal(s, f.sunDirection.xyz), -mul(f.view, float4(position, 1.0)).z, float2(id.xy), f.frameIndex);
            sunRay *= mapVisibility;
        }
    }
#ifndef NOVA_NO_RT_REFLECTIONS
    // The raster renderer traces reflections of smooth surfaces only; the hybrid renderer has a denoiser for the noisy rough ones too.
    float roughLimit = hy != kInvalid ? 1.01 : 0.65;
    bool traceCoat = s.coatWeight > 0.0 && s.coatRoughness < roughLimit;
    bool traceBase = s.roughness < roughLimit && (!traceCoat || s.specularWeight > 0.0 || s.metalness > 0.0 || s.thinFilm > 0.0);
    if (((p.flags & 2u) != 0 && (traceBase || traceCoat)) || hairTraced)
    {
        RtScene sc;
        sc.instances = p.instances;
        sc.materials = p.materials;
        sc.lights = p.lights;
        sc.env = p.env;
        sc.tlas = p.tlas;
        sc.linearClamp = p.linearClamp;
        StructuredBuffer<DdgiData> rtDdgi = DescriptorHandle<StructuredBuffer<DdgiData>>(uint2(p.env[0].ddgi, 0));
        Texture2D<float4> rtDfg = p.dfg;
        SamplerState rtSampler = p.linearClamp;
#if defined(NOVA_HAIR_TRACE) || defined(NOVA_RESOLVE_PT)
        if (hairTraced)
        {
            // The shading multiplies the reflection with the hair's specular albedo (kHairSpecAlbedo): the fibre weight is divided by it here.
            BsdfInputs hb = makeBsdf(s, viewDir, rtDfg, rtSampler);
            reflection = ptHairSample(sc, position, hb, s.modelParams.w, id.xy, f, rtDfg, rtSampler, max(p.env[0].ptBounces, kPtHairMinBounces) - 1u, makeRcView(), reflectionDistance);
            reflection.rgb /= kHairSpecAlbedo;
        }
        else
#endif
        {
            // Trace the two distributions independently. A shared normal and roughness
            // need only one integral. Keep the path integrator in a single loop body.
            bool share = traceCoat && traceBase && s.roughness == s.coatRoughness && all(coatNormal == s.normal);
            float baseImportance = reflectionImportance(s, viewDir);
            float coatF0 = dielectricF0Scalar(s.coatIor);
            float coatImportance = saturate(s.coatWeight) * lerp(coatF0, 1.0, pow(1.0 - saturate(dot(coatNormal, viewDir)), 5.0));
            coatTraced = traceCoat;
            // Both layers share one reprojection guide. Splitting a sharp layer from
            // a noisy one changes the filter footprint at every reflected silhouette.
            exactReflections = true;
            [loop] for (uint layer = traceBase ? 0u : 1u; layer < (traceCoat && !share ? 2u : 1u); layer++)
            {
                float roughness = layer == 0u ? s.roughness : s.coatRoughness;
                float3 normal = layer == 0u ? s.normal : coatNormal;
                float importance = share ? max(baseImportance, coatImportance) : (layer == 0u ? baseImportance : coatImportance);
                float distance;
                float4 incoming;
                bool exactMirror;
                uint samples = 0;
                bool centered = false;
#ifdef NOVA_MIRROR_LAYER
                centered = layer == 0u && roughness <= 0.04 && s.metalness > 0.95 && dot(normal, geometricNormal) > 0.9999 && !traceCoat;
#endif
                HitInfo primary;
                primary.instance = kInvalid;
#ifdef NOVA_RESOLVE_PT
                if (pathTracingOn())
                    incoming = ptSpecular(sc, position, geometricNormal, normal, viewDir, roughness, id.xy, f, rtDfg, rtSampler, p.env[0].ptBounces - 1u, makeRcView(), distance, exactMirror, primary);
                else
#endif
                    incoming = traceReflectionEx(sc, position, geometricNormal, normal, viewDir, roughness, importance, id.xy, f, rtDdgi[0], makeRcView(), rtDfg, rtSampler, distance, exactMirror, primary, samples, centered, projection, ss.materialFlags, ss.dpdx, ss.dpdy, spatialGuide);
#ifdef NOVA_MIRROR_MOTION
#ifdef NOVA_MIRROR_LAYER
                if (samples > 0 && incoming.a > 0)
                {
                    mirrorLayer[id.xy] = float4(min(incoming.rgb,65504.0), float(samples));
                }
#endif
                if (layer == 0u && primary.instance != kInvalid && roughness <= 0.04 && s.metalness > 0.95 && dot(normal, geometricNormal) > 0.9999 && !traceCoat)
                {
                    InstanceData target = sc.instances[primary.instance];
                    // Project the virtual image across each frame's own plane. Subtract the
                    // actual current projection, including any off-center ray within the pixel.
                    Triangle tri = loadTriangle(target, primary.prim);
                    float3 b = float3(1.0-primary.b12.x-primary.b12.y, primary.b12);
                    float3 hit = interp3(tri.w0, tri.w1, tri.w2, b);
                    float3 local = interp3(tri.v0.position, tri.v1.position, tri.v2.position, b);
                    if (target.prevVertexBuffer != kInvalid)
                    {
                        uint3 idx = rawBuffer(target.indexBuffer).Load3(primary.prim * 12);
                        ByteAddressBuffer vertices = rawBuffer(target.prevVertexBuffer);
                        local = interp3(asfloat(vertices.Load3(idx.x*16)), asfloat(vertices.Load3(idx.y*16)), asfloat(vertices.Load3(idx.z*16)), b);
                    }
                    float3 old = mul(target.prevWorld, float4(local,1)).xyz;
                    float3 prevImage = old - 2.0 * ss.previousPlane.xyz * dot(ss.previousPlane, float4(old,1));
                    float4 prev = mul(f.prevViewProj, float4(prevImage,1));
                    float4 now = mul(f.viewProj, float4(position + reflect(hit-position, geometricNormal),1));
                    if (prev.w > 1e-4 && now.w > 1e-4)
                    {
                        float2 offset = motionVector(f, now.xy / now.w, prev) - motionUv;
                        if (all(isfinite(offset))) mirrorVelocity[id.xy] = clamp(offset,-2.0,2.0);
                    }
                }
#endif
                exactReflections = exactReflections && exactMirror;
                if (hy == kInvalid) incoming.a *= 1.0 - smoothstep(0.5, 0.65, roughness);
                if (layer == 0u) { reflection = incoming; reflectionDistance = distance; }
                if (layer == 1u || share) { coatReflection = incoming; coatDistance = distance; }
            }
        }
    }
#endif
#endif
    if (ssrPossible() && reflection.a == 0.0 && s.roughness < 0.65 && p.env[0].ssr != kInvalid)
    {
        ByteAddressBuffer table = rawBuffer(p.env[0].ssr);
        // Integrate the visible GGX lobe with deterministic strata. Misses retain their share of
        // environment lighting. No pixel hash or frame phase to crawl across the surface.
        uint rays = s.roughness > 0.04 ? table.Load((kSsrMaxLevels + 8) * 4) : 1u;
        float4 integral = 0;
        [loop]
        for (uint ray = 0; ray < rays; ++ray)
        {
            float radius2 = rays == 1 ? 0.0 : (rays == 4 ? ((ray & 1u) == 0 ? 0.25 : 0.75) : 0.5);
            float2 stratum = float2(radius2, (float(ray) + 0.5) / float(rays));
            float4 sampleHit = 0;
            SsrHit hit = ssrReflectionHit(table, f, position, geometricNormal, s.normal, viewDir, s.roughness, stratum);
            if (hit.weight > 0.0 && (p.flags & 32768u) != 0)
            {
                // The opaque color and Hi-Z are in the same projection. Use the actual hit texel,
                // avoiding interpolation across silhouettes and a second application of jitter.
                float2 uv = (floor(hit.pixel) + 0.5) * f.screen.zw;
                float4 clip = float4(uv * float2(2,-2) + float2(-1,1), hit.depth, 1.0);
                sampleHit = sampleSsr(table, f.screen.xy, hit, clip, float2(0,0)).color;
            }
            else if (hit.weight > 0.0)
            {
                // Motion is still being written by this dispatch. The immutable visibility layer matches Hi-Z.
#ifdef NOVA_COVERAGE
                uint2 key = loadCoverageID(p.coverage[p.coverage[0].count - 1], uint2(hit.pixel));
#else
                uint2 key = p.visibility.Load(int3(uint2(hit.pixel), 0));
#endif
                if (key.x != 0)
                {
                    SurfaceTriangle tri = surfaceTriangle(key, f, ssrNdc(hit, f.screen.xy), p.instances, p.env[0].virtualGeometry);
                    float4 c0 = previousClip(tri, f, tri.previous0);
                    float4 c1 = previousClip(tri, f, tri.previous1);
                    float4 c2 = previousClip(tri, f, tri.previous2);
                    float4 pc = c0 * tri.bary.lambda.x + c1 * tri.bary.lambda.y + c2 * tri.bary.lambda.z;
                    sampleHit = sampleSsr(table, f.screen.xy, hit, pc, ssrDepthSlope(c0, c1, c2, f.screen.xy)).color;
                }
            }
            integral += float4(sampleHit.rgb * sampleHit.a, sampleHit.a);
        }
        reflection = float4(integral.rgb / max(integral.a, 1e-6), integral.a / float(rays));
        reflection.a *= 1.0 - smoothstep(0.5, 0.65, s.roughness);
    }
    LightingResources res;
    res.lights = p.lights; res.env = p.env; res.shadow = p.shadow; res.dfg = p.dfg; res.linearClamp = p.linearClamp;
#ifndef NOVA_RASTER
    if (hy != kInvalid)
    {
        // Hybrid renderer: the lighting comes out as a diffuse and a specular signal, divided by the material factors so the denoiser sees
        // (mostly) lighting only; the composite pass multiplies the denoised result with the same factors and adds the emission.
        float3 restirDiffuse = float3(0, 0, 0), restirSpecular = float3(0, 0, 0);
        float3 exactLocal = 0;
        if (hybridSlot(hy, kHybridLights) != kInvalid)
        {
#if defined(NOVA_RT) && defined(NOVA_COVERAGE)
            if (!owner)
            {
                RtScene sc;
                sc.instances = p.instances; sc.materials = p.materials; sc.lights = p.lights;
                sc.env = p.env; sc.tlas = p.tlas; sc.linearClamp = p.linearClamp;
                Texture2D<float4> dfg = p.dfg;
                SamplerState samplerDfg = p.linearClamp;
                BsdfInputs bs = makeBsdf(s, viewDir, dfg, samplerDfg);
                Rng rng = makeRng(id.xy, f.frameIndex * 13u + 1u + pcgHash(vis.x ^ pcgHash(vis.y)) + projection.x);
                rsIndependent(hybridSlot(hy, kHybridLightGrid), sc, bs, position, geometricNormal, rng, restirDiffuse, restirSpecular);
            }
            else
#endif
            {
                float4 direct = hybridSrv(hy, kHybridLights).Load(int3(id.xy, 0));
                restirDiffuse = direct.rgb;
                restirSpecular = hybridSrv(hy, kHybridLightsSpecular).Load(int3(id.xy, 0)).rgb;
                if (direct.a > 0 && !sssSkin)
                {
                    exactLocal = restirDiffuse + restirSpecular;
                    restirDiffuse = restirSpecular = 0;
                }
            }
        }
        float4 giSample = float4(0, 0, 0, 0);
        float giDistance = 1e4;
        float3 giHitPosition = float3(0, 0, 0), giHitNormal = float3(0, 0, 1);
        bool giSky = false, giTraced = false;
#if defined(NOVA_RT) && !defined(NOVA_NO_RT_GI)
        if (rtGiOn() && !hairTraceThis)
        {
            RtScene gs;
            gs.instances = p.instances; gs.materials = p.materials; gs.lights = p.lights; gs.env = p.env; gs.tlas = p.tlas; gs.linearClamp = p.linearClamp;
            StructuredBuffer<DdgiData> giDdgi = DescriptorHandle<StructuredBuffer<DdgiData>>(uint2(p.env[0].ddgi, 0));
            Texture2D<float4> giDfg = p.dfg;
            SamplerState giSampler = p.linearClamp;
#ifdef NOVA_RESOLVE_PT
            if (pathTracingOn())
            {
                giSample = ptDiffuseSample(gs, position, geometricNormal, s.normal, id.xy, f, giDfg, giSampler, p.env[0].ptBounces - 1u, makeRcView(), giDistance, giHitPosition, giHitNormal, giSky);
                giTraced = true;
            }
            else
#endif
            {
                // Only the guide surface has its own NRD history. For other near edges
                // use established irradiance, never a neighbour's shaded material color.
                // Keep a fresh ray for cold cells and strongly perturbed shading normals.
                RcView giCache = makeRcView();
                float3 cachedGi;
                bool distant = length(position - f.cameraPosition.xyz) >= 0.5 * giCache.lodDistance;
                bool edge = !owner && dot(s.normal, geometricNormal) > 0.95;
                if ((distant || edge) && giCache.lookupSamples(f, position, geometricNormal, distant ? 1.0 : 16.0, cachedGi))
                {
                    giSample = float4(cachedGi, 1.0);
                    giDistance = 1e4;
                }
                else
                {
                    giSample = traceDiffuseGiSample(gs, position, geometricNormal, s.normal, id.xy, f, giDdgi[0], giCache, giDfg, giSampler, 0u, giDistance, giHitPosition, giHitNormal, giSky);
                    giTraced = true;
                }
            }
        }
#endif
        bool separateSun = reconstructSun && sunRay >= 0.0;
        HybridShading hs = shadeSurfaceHybrid(s, viewDir, position, (ss.instanceFlags & kInstanceReceiveShadow) != 0, id.xy, f, res, reflection, lightShadow,
                                              sunRay, true, restirDiffuse, restirSpecular, giSample, separateSun, coatReflection, exactReflections);
        hs.emission += exactLocal;
        if (separateSun)
        {
            hybridUav(hy, kHybridPenumbra)[id.xy] = float4(penumbra, 0, 0, 0);
            float clipW = abs(mul(f.viewProj, float4(position, 1)).w);
            float radius = penumbra * abs(f.proj[1][1]) * (0.5 * f.screen.y) / max(clipW, 1e-6);
            float guide = penumbra == 65504.0 ? -1.0 : min(radius, 32.0);
            hybridUav(hy, kHybridSun)[id.xy] = float4(hs.sun * mapVisibility, guide);
        }
        if (causticMapPossible() && hs.diffuseAlbedo.x + hs.diffuseAlbedo.y + hs.diffuseAlbedo.z > 1e-4)
        {
            // Caustics (nova/caustic): light that mirrors and glass bring to this surface; crisp, like the traced sun (the map is averaged over frames already).
            CausticView caustics = causticViewFromTable(p.env[0].caustic);
            float3 irradiance;
            if (caustics.lookup(f, position, geometricNormal, irradiance))
                hs.emission += hs.diffuseAlbedo * irradiance / kPi;
        }
        // One depth/motion pair owns the denoiser and reservoirs. Other surfaces still
        // evaluate their own rays, direct visibility and emission, without overwriting it.
        if (!owner)
        {
            radiance = float4((hs.diffuse + hs.specular + hs.emission) * exposure, 1.0);
            return;
        }
        if (hybridSlot(hy, kHybridGiReservoirs) != kInvalid)
        {
            // ReSTIR GI: the bounce traced above is this pixel's initial reservoir (M = 1, contribution weight 1 / pdf = pi / cos); the passes after the resolve
            // pass resample it with the neighbours and the previous frame and correct the lighting by (new - init) * scale.
            if (giTraced && giSample.a > 0.0)
            {
                float3 giDir = giSky ? giHitPosition : normalize(giHitPosition - position);
                GiReservoir r = giEmpty();
                r.xs = giHitPosition; r.ns = giHitNormal; r.L = giSample.rgb; r.M = 1.0;
                r.W = kPi / max(dot(s.normal, giDir), 1e-3);
                r.flags = kGiValid | (giSky ? kGiSky : 0u);
                GiGeo g;
                g.pos = position; g.n = s.normal; g.init = giSample.rgb; g.scale = hs.diffuseAlbedo * s.occlusion; g.valid = 1u;
                RWStructuredBuffer<uint4> resB = DescriptorHandle<RWStructuredBuffer<uint4>>(uint2(hybridSlot(hy, kHybridGiReservoirs), 0));
                RWStructuredBuffer<uint4> geoB = DescriptorHandle<RWStructuredBuffer<uint4>>(uint2(hybridSlot(hy, kHybridGiReceivers), 0));
                giStore(resB, id.y * renderSize().x + id.x, r);
                giStoreGeo(geoB, id.y * renderSize().x + id.x, g);
            }
            else
                giWriteEmpty(hy, id.xy);
        }
        denoise = true;
        // The denoiser knows one roughness: anisotropic highlights are as sharp as their narrow axis.
        // Match the single specular guide and distance to the dominant integrated
        // lobe. A random miss must not switch interfaces and invalidate history.
        bool coatGuide = coatTraced && hs.coatDominant;
        if (coatGuide) reflectionDistance = coatDistance;
        float3 guideNormal = coatGuide ? coatNormal : s.normal;
        float guideRoughness = coatGuide ? s.coatRoughness : s.roughness;
        if (!coatGuide && s.anisotropy > 0.0)
        {
            float a = clamp(s.anisotropy, 0.0, 0.99);
            float alpha = max(s.roughness, kMinRoughness);
            alpha *= alpha;
            guideRoughness = sqrt((1.0 - a) * alpha * sqrt(2.0 / (1.0 + (1.0 - a) * (1.0 - a))));
        }
        float sssWeight = 0.0;
        if (sssSkin)
        {
            sssWeight = saturate(s.subsurface);
            hs.diffuse += hs.crispDiffuse;     // the exact sun and lights scatter with the rest
            hs.emission -= hs.crispDiffuse;
        }
        float3 diffuseFactor = hybridFactor(hs.diffuseAlbedo);
        float3 specularFactor = hybridFactor(hs.specularAlbedo);
        float viewZ = mul(f.view, float4(position, 1.0)).z;
        float3 diffuse = hs.diffuse, specular = hs.specular;
#ifdef NOVA_HAIR_TRACE
        if (hairTraceThis)
        {
            // The whole traced strand lighting is averaged over frames here and bypasses the denoiser (emission): its noise is per strand, not per surface.
            hs.emission = hairAccumulate(id.xy, hs.diffuse + hs.specular + hs.emission, viewZ, motionUv);
            diffuse = float3(0, 0, 0);
            specular = float3(0, 0, 0);
        }
#endif
        float3 excess = nrdExcess(diffuse, diffuseFactor);
        diffuse -= excess;
        hs.emission += excess;
        if (sssWeight > 0.0)
        {
            // The scattered share of the demodulated signal goes through the blur (nova/sss), which adds it back to the signal before the denoiser.
            sssTarget0()[id.xy] = float4(sssWeight * diffuse / diffuseFactor, abs(viewZ));
            sssTarget1()[id.xy] = float4(hs.diffuseAlbedo, s.subsurfaceRadius);
            diffuse *= 1.0 - sssWeight;
        }
        hybridUav(hy, kHybridDiffuseSignal)[id.xy] = nrdPackSignal(diffuse / diffuseFactor, giSample.a > 0.0 ? nrdNormHitDist(giDistance, viewZ, 1.0) : 0.05);
        hybridUav(hy, kHybridSpecularSignal)[id.xy] = nrdPackSignal(specular / specularFactor, nrdNormHitDist(reflectionDistance, viewZ, coatGuide ? s.coatRoughness : s.roughness));
        hybridUav(hy, kHybridNormalRoughness)[id.xy] = nrdPackNormalRoughness(guideNormal, guideRoughness);
        hybridUav(hy, kHybridViewZ)[id.xy] = float4(viewZ, 0, 0, 0);
        hybridUav(hy, kHybridDiffuseFactor)[id.xy] = float4(diffuseFactor, 0);
        hybridUav(hy, kHybridSpecularFactor)[id.xy] = float4(specularFactor, 0);
        hybridUav(hy, kHybridEmission)[id.xy] = float4((hs.emission + nrdExcess(specular, specularFactor)) * exposure, 0);
        hybridUav(hy, kHybridGuideNormal)[id.xy] = float4(guideNormal, guideRoughness);
        radiance = float4((diffuse + specular + hs.emission + hs.sun * sunRay) * exposure, 1.0);
        return;
    }
#endif
#ifndef NOVA_NO_SKIN
    if (sssSkin)
    {
        // Skin of the rasterizer: the scattered share of the diffuse light goes to the blur pass, which adds albedo * blurred irradiance to the image.
        HybridShading hs = shadeSurfaceHybrid(s, viewDir, position, (ss.instanceFlags & kInstanceReceiveShadow) != 0, id.xy, f, res, reflection, lightShadow, sunRay, true,
                                              float3(0, 0, 0), float3(0, 0, 0), float4(0, 0, 0, 0), false, coatReflection);
        float w = saturate(s.subsurface);
        float3 diffuseAll = hs.diffuse + hs.crispDiffuse;
        float3 rest = hs.specular + hs.emission - hs.crispDiffuse + (1.0 - w) * diffuseAll;
        sssTarget0()[id.xy] = float4(w * diffuseAll / max(hs.diffuseAlbedo, float3(1e-3, 1e-3, 1e-3)) * exposure, -mul(f.view, float4(position, 1.0)).z);
        sssTarget1()[id.xy] = float4(hs.diffuseAlbedo, s.subsurfaceRadius);
        radiance = float4(rest * exposure, 1.0);
        return;
    }
#endif
    float3 color = shadeSurface(s, viewDir, position, (ss.instanceFlags & kInstanceReceiveShadow) != 0, id.xy, f, res, reflection, lightShadow, sunRay, coatReflection);
    if (causticMapPossible() && s.transmission <= 0.0)
    {
        CausticView caustics = causticViewFromTable(p.env[0].caustic);
        float3 irradiance;
        if (caustics.lookup(f, position, geometricNormal, irradiance))
        {
            Texture2D<float4> cDfg = p.dfg;
            SamplerState cSampler = p.linearClamp;
            BsdfInputs cb = makeBsdf(s, viewDir, cDfg, cSampler);
            color += (cb.diffuse + cb.fmsEms) * irradiance / kPi;
        }
    }
#ifdef NOVA_HAIR_TRACE
    if (hairTraceThis)
        color = hairAccumulate(id.xy, color, -mul(f.view, float4(position, 1.0)).z, motionUv);
#endif
    radiance = float4(color * exposure, 1.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    FrameData f = p.frame[0];
    if (any(id.xy >= uint2(f.screen.xy))) return;
    float2 ndcPerPixel = f.screen.zw * float2(2, -2);
    float2 center = (float2(id.xy) + 0.5) * ndcPerPixel + float2(-1, 1);
    float4 color;
    float2 motion;
    float axialDepth;
    bool denoise;
#ifdef NOVA_COVERAGE
    StructuredBuffer<CoverageSample> samples = p.coverage;
    uint remaining = coverageMask(samples);
    uint layerChannels = (p.flags >> 28u) & 3u; // 0 direct average, 1 colors, 2 colors and motion
    float4 sum = 0;
    bool first = true;
    float primaryCount = 0;
    [loop]
    while (remaining != 0)
    {
        CoverageGroup group = takeCoverage(samples, id.xy, remaining);
        bool split = false;
        if ((p.flags & 8192u) != 0 && group.surface.x != 0 && countbits(group.mask) > 1)
        {
            uint material = p.instances[group.surface.x - 1].material;
            split = (p.materials[material].flags & (1u << 11)) != 0; // MATERIAL_PER_SAMPLE
        }
        [loop]
        do
        {
            CoverageGroup g = group;
            if (split) g = takeCoverageSample(samples, group);
            // Frame matrices belong to the last projection. The first iteration always includes it.
            float2 ndc = center + (f.jitter.xy - g.shiftPx) * ndcPerPixel;
            // A centroid represents a single shading event. Individual projections use their
            // original ordinal, even for a singleton triangle or a non-contiguous group.
            uint2 projection = countbits(g.mask) == 1 ? uint2(firstbithigh(g.mask), samples[0].count) : uint2(0, 1);
            resolveSample(id, first, denoise, projection, f, g.surface, ndc, color, motion, axialDepth);
            // Fog each visible surface before averaging. The sky pass handles atmospheric sky separately.
            if (!denoise && (p.flags & 0x40000000u) != 0 && (g.surface.x != 0 || (p.flags & 16384u) == 0))
                color.rgb = hazeRadiance(p.env[0].haze, p.linearClamp, color.rgb, axialDepth,
                                         (float2(id.xy) + 0.5) * f.screen.zw, sceneExposure(f, p.exposureState));
            // Mark exactly those projections that will receive the reconstructed primary
            // signal. Sky, debug and unlit surfaces bypass the composite completely.
#ifndef NOVA_RASTER
            if (denoise)
            {
                primaryCount = float(countbits(g.mask));
                color = layerChannels == 0 ? float4(0) : float4(0, 0, 0, -1);
            }
#endif
            if (first) p.motion[id.xy] = motion;
            first = false;
            if (!all(isfinite(color))) color = 0;
            if (layerChannels == 0)
                sum += color * float(countbits(g.mask));
            else
            {
                // Each projection still needs its own sky, forward depth test or sample effect.
                StructuredBuffer<uint> layers = DescriptorHandle<StructuredBuffer<uint>>(p.output);
                for (uint bits = g.mask; bits != 0; bits &= bits - 1u)
                {
                    uint i = firstbitlow(bits);
                    uint slot = layers[i];
                    RWTexture2D<float4> layer = DescriptorHandle<RWTexture2D<float4>>(uint2(NonUniformResourceIndex(slot), 0));
                    layer[id.xy] = color;
                    if (layerChannels == 2 && i + 1u < samples[0].count)
                    {
                        uint velocitySlot = layers[samples[0].count + i];
                        RWTexture2D<float2> velocity = DescriptorHandle<RWTexture2D<float2>>(uint2(NonUniformResourceIndex(velocitySlot), 0));
                        velocity[id.xy] = motion;
                    }
                }
            }
        } while (split && group.mask != 0);
    }
    if (layerChannels == 0)
    {
        RWTexture2D<float4> hdr = DescriptorHandle<RWTexture2D<float4>>(p.output);
        if (primaryCount > 0) sum.a = primaryCount;
        hdr[id.xy] = sum / float(samples[0].count);
    }
#else
#ifdef NOVA_MIRROR_MOTION
    uint2 projection = uint2(0,1);
#else
    uint2 projection = p.projection;
#endif
    resolveSample(id, true, denoise, projection, f, p.visibility.Load(int3(id.xy, 0)), center, color, motion, axialDepth);
    p.output[id.xy] = color;
#ifndef NOVA_LOOK_DATA
    p.motion[id.xy] = motion;
#endif
#endif
}
