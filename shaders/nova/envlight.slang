// nova/envlight: image-based lighting lookups (the maps are built by nova/env.slang, see engine/render/environment.ts).
import nova.common;

static const float kEnvPi = 3.14159265358979;

struct EnvData
{
    uint spec[8];       // srv indices of the prefiltered radiance levels, roughness = level / (levelCount - 1)
    uint irradiance;    // srv index of the cosine-convolved map (E / pi)
    uint levelCount;
    uint samp;          // sampler heap index (linear, repeat)
    uint present;       // 0: no environment
    float intensity;
    float rotation;     // radians around +Y
    uint ddgi;          // srv index of the DDGI probe grid data buffer (nova/ddgidata)
    uint linearDepth;   // srv index of the linear depth texture (contact shadows), kInvalid when there is none
    uint decals;        // srv index of the decal buffer (nova/decals), kInvalid when the scene has none
    uint sceneColor;    // srv index of the table of refraction levels (blurred copies of the opaque scene), kInvalid when unused
    uint ssr;           // srv index of the screen space reflection table (nova/ssr), kInvalid when unused
    uint virtualGeometry;   // srv index of the table the resolve pass reads virtual geometry through (nova/vgeo), kInvalid when unused
    uint hybrid;            // srv index of the table of hybrid renderer targets (nova/hybrid), kInvalid in raster mode
    float aoRadius;         // ray traced ambient occlusion: ray length in meters (hybrid mode)
    uint ptBounces;         // mode=pt: scattering events per path after the first hit (>= 1)
    uint reflectionSamples;  // Low byte: raster or hybrid paths per distinct eligible reflection lobe. Upper 24 bits: screen mask SRV + 1, zero when absent.
    uint haze;              // srv index of the haze table (aerial perspective + fog volumes the forward pass applies to blended surfaces, see nova/forward), kInvalid when unused
    uint lightGrid;         // srv index of the clustered light lists (nova/lightgrid; the lighting loops only visit the lights that reach their cluster), kInvalid when unused
    uint rcache;            // srv index of the radiance cache table (nova/rcache), kInvalid when unused
    uint reflectBounces;    // ray traced reflections: segments of a mirror on mirror chain (0 = off, 1 = one hit, see nova/rtreflect)
    uint sss0;              // uav index of the screen space subsurface scattering targets the resolve pass fills (nova/sss): irradiance and view distance, kInvalid when off
    uint sss1;              // uav index of the skin albedo and mean free path target
    uint caustic;           // srv index of the caustic map table (nova/caustic), kInvalid when unused
    uint hairHistory;       // uav index of the traced hair accumulation (nova/hairtrace: two frames side by side), kInvalid when off
};

float2 envDirToUv(float3 d, float rotation)
{
    return float2(atan2(d.x, -d.z) / (2.0 * kEnvPi) + 0.5 - rotation / (2.0 * kEnvPi), acos(clamp(d.y, -1.0, 1.0)) / kEnvPi);
}

float3 envSpecular(EnvData e, float3 dir, float roughness)
{
    float lod = saturate(roughness) * float(e.levelCount - 1);
    uint i0 = min((uint)floor(lod), e.levelCount - 1);
    uint i1 = min(i0 + 1, e.levelCount - 1);
    float2 uv = envDirToUv(dir, e.rotation);
    SamplerState s = samplerState(e.samp);
    float3 a = texture2D(e.spec[i0]).SampleLevel(s, uv, 0).rgb;
    float3 b = texture2D(e.spec[i1]).SampleLevel(s, uv, 0).rgb;
    return lerp(a, b, lod - float(i0)) * e.intensity;
}

float3 envIrradiance(EnvData e, float3 n)
{
    return texture2D(e.irradiance).SampleLevel(samplerState(e.samp), envDirToUv(n, e.rotation), 0).rgb * e.intensity;
}

// Lagarde & de Rousiers: occlusion of the specular lobe from ambient occlusion.
float specularOcclusion(float nov, float ao, float roughness)
{
    return saturate(pow(nov + ao, exp2(-16.0 * roughness - 1.0)) - 1.0 + ao);
}
