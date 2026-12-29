// nova/hybrid: the hybrid renderer's shared pieces: the table of its render targets (EnvData.hybrid), the NRD front end (radiance in YCoCg, normalised hit
// distance, normal and roughness packing) and the material factors the noisy signals are divided by before denoising and multiplied by afterwards.
import nova.common;
import nova.pbr;
import nova.envlight;

// Slots of the table (uint32 each) the renderer writes into a small buffer (engine/render/hybrid.ts).
static const uint kHybridDiffuseSignal = 0;     // uav rgba16f: demodulated diffuse radiance (YCoCg) and normalised hit distance
static const uint kHybridSpecularSignal = 1;    // uav rgba16f: same for the specular signal
static const uint kHybridNormalRoughness = 2;   // uav rgba16f: NRD packed normal and roughness
static const uint kHybridViewZ = 3;             // uav r32f: view space z of the surface, 1e30 where nothing is denoised (sky, unlit)
static const uint kHybridDiffuseFactor = 4;     // uav rgba16f: what the diffuse signal is multiplied by after denoising (rgb), diffuse albedo
static const uint kHybridSpecularFactor = 5;    // uav rgba16f: same for the specular signal (rgb), specular albedo (for DLSS RR)
static const uint kHybridEmission = 6;          // uav rgba16f: exposed light that bypasses the denoiser
static const uint kHybridLights = 7;            // srv rgba16f: diffuse radiance of the sampled local lights (ReSTIR DI), kInvalid: none
static const uint kHybridLightsSpecular = 8;    // srv rgba16f: specular radiance of the sampled local lights
static const uint kHybridPenumbra = 9;         // uav r16f: optional SIGMA input
static const uint kHybridSun = 10;             // uav rgba16f: direct radiance before stochastic visibility, w: radius in pixels (capped at 32), -1 lit, 0 invalid
static const uint kHybridLightGrid = 11;       // ReSTIR DI source table for independently shaded coverage groups
static const uint kHybridGuideNormal = 12;      // uav rgba16f: world normal and roughness (DLSS ray reconstruction)
static const uint kHybridGiReservoirs = 13;     // uav StructuredBuffer<uint4>: ReSTIR GI reservoirs of this frame (nova/restirgi), kInvalid: off
static const uint kHybridGiReceivers = 14;      // uav StructuredBuffer<uint4>: ReSTIR GI receivers (surface point, normal, initial estimate, factors)

static const uint kHybridReflectionGuide = 15; // 1 when rough reflection distances are reconstructed before NRD

uint hybridSlot(uint table, uint slot)
{
    StructuredBuffer<uint> t = DescriptorHandle<StructuredBuffer<uint>>(uint2(table, 0));
    return t[slot];
}

RWTexture2D<float4> hybridUav(uint table, uint slot)
{
    return DescriptorHandle<RWTexture2D<float4>>(uint2(hybridSlot(table, slot), 0));
}

Texture2D<float4> hybridSrv(uint table, uint slot)
{
    return DescriptorHandle<Texture2D<float4>>(uint2(hybridSlot(table, slot), 0));
}

float3 nrdLinearToYCoCg(float3 c)
{
    return float3(dot(c, float3(0.25, 0.5, 0.25)), dot(c, float3(0.5, 0.0, -0.5)), dot(c, float3(-0.25, 0.5, -0.25)));
}

float3 nrdYCoCgToLinear(float3 c)
{
    float t = c.x - c.z;
    return max(float3(t + c.y, c.x + c.z, t - c.y), 0.0);
}

/// NRD_NORMAL_ENCODING 2: octahedral normal in xy, signed roughness in z (see NRD.hlsli).
float4 nrdPackNormalRoughness(float3 n, float roughness)
{
    n /= abs(n.x) + abs(n.y) + abs(n.z);
    float3 r;
    r.y = n.y * 0.5 + 0.5;
    r.x = n.x * 0.5 + r.y;
    r.y -= n.x * 0.5;
    roughness = max(roughness, 1.5 / 512.0);
    r.z = (n.z < 0.0 ? -roughness : roughness) * 0.5 + 0.5;
    return float4(r, 0.0);
}

/// REBLUR hit distance normalisation with the default nrd::ReblurHitDistanceParameters (A 3, B 0.1, C 20).
float nrdNormHitDist(float hitDist, float viewZ, float roughness)
{
    float f = 1.0 - exp2(-200.0 * roughness * roughness);
    f *= sqrt(saturate(roughness));
    return saturate(hitDist / ((3.0 + abs(viewZ) * 0.1) * lerp(20.0, 1.0, f)));
}

// Keep history independent of exposure. Route energy beyond the half-float signal range
// through the existing unfiltered lighting channel rather than clipping a dimmed highlight.
static const float kNrdLimit = 65000.0;
float3 nrdExcess(float3 radiance, float3 factor)
{
    return max(radiance - kNrdLimit * factor, 0.0);
}

float4 nrdPackSignal(float3 radianceOverFactor, float normHitDist)
{
    float3 r = any(isnan(radianceOverFactor)) || any(isinf(radianceOverFactor)) ? float3(0, 0, 0) : clamp(radianceOverFactor, 0.0, kNrdLimit);
    return float4(nrdLinearToYCoCg(r), saturate(normHitDist));
}

/// Material factors for demodulation: the same values divide the noisy radiance and multiply the denoised one, so the clamp only limits how much
/// the denoiser has to carry, it does not bias the image.
float3 hybridFactor(float3 albedo)
{
    return lerp(float3(0.02, 0.02, 0.02), float3(1, 1, 1), saturate(albedo));
}
