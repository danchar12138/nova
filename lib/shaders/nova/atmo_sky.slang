// Draws the sky where nothing was drawn (reversed z depth == 0): sky view LUT, solar disc. Runs between the resolve and the
// forward pass, so transparent objects blend over the sky. Writes exposed radiance, like the resolve pass.
import nova.common;
import nova.atmosphere;
import nova.coverage;
import nova.haze;

struct Params
{
    DescriptorHandle<StructuredBuffer<AtmosphereData>> atm;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<Texture2D<float4>> depth;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<Texture2D<float4>> lutT;
    DescriptorHandle<Texture2D<float4>> skyView;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<SamplerState> samp;
    uint2 size;
    DescriptorHandle<Texture3D<float4>> skyFog;
    uint fogSlices;
    DescriptorHandle<StructuredBuffer<CoverageSample>> table;
    DescriptorHandle<StructuredBuffer<float4x4>> inverseViewProjections;
};
ConstantBuffer<Params> p : register(b0);

float4 skyRadiance(uint2 pixel, float4x4 invViewProj)
{
    AtmosphereData a = p.atm[0];
    FrameData f = p.frame[0];
    float exposure = sceneExposure(f, p.exposureState);
    float2 pixelNdc = (float2(pixel) + 0.5) * f.screen.zw * float2(2, -2) + float2(-1, 1);
    float4 wp = mul(invViewProj, float4(pixelNdc, 0.001, 1.0));
    float3 V = normalize(wp.xyz / wp.w - f.cameraPosition.xyz);

    AtmoLuts luts;
    luts.transmittance = p.lutT;
    luts.multiScatter = p.lutT;
    luts.samp = p.samp;
    float viewHeight = observerRadius(a, f.cameraPosition.y);
    float3 P = float3(0, viewHeight, 0);
    float3 sky = skyViewLookup(p.skyView, p.samp, a, viewHeight, V);
    bool hitsGround = raySphereNearest(P, V, a.radii.x) >= 0.0;
    float3 tView = sampleTransmittance(luts, a, viewHeight, V.y);
    float3 extra = a.night.rgb;   // night sky glow
    float3 disc = float3(0, 0, 0);
    if (!hitsGround)
    {
        float cosSun = dot(V, a.sun.xyz);
        if (cosSun > a.sun.w)
        {
            float solid = 2.0 * kAtmPi * (1.0 - a.sun.w);
            float edge = saturate((cosSun - a.sun.w) / (0.3 * (1.0 - a.sun.w)));
            disc += a.sunE.rgb * tView / solid * edge;
        }
    }
    // The disc is limited after exposure so the half float image (and the temporal filter) never sees an infinite value.
    float3 discExposed = min(disc * exposure, float3(a.sunE.w, a.sunE.w, a.sunE.w));
    float3 color = (sky + extra) * exposure + discExposed;
    if (p.fogSlices != 0)
        color = fogRadiance(p.skyFog, p.samp, color, (float2(pixel) + 0.5) * f.screen.zw, exposure, 1.0, float(p.fogSlices));
    return float4(color, 1.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> depthTex = p.depth;
    if (depthTex.Load(int3(id.xy, 0)).r > 0.0)
        return;
    p.output[id.xy] = skyRadiance(id.xy, p.frame[0].invViewProj);
}

// No forward draws: integrate only unoccupied samples. The opaque sum already includes 1/N.
[shader("compute")]
[numthreads(8, 8, 1)]
void integrate(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    StructuredBuffer<CoverageSample> samples = p.table;
    uint count = samples[0].count;
    float4 sky = 0;
    uint uncovered = 0;
    for (uint i = 0; i < count; ++i)
    {
        if (loadCoverageID(samples[i], id.xy).x != 0) continue;
        sky += skyRadiance(id.xy, p.inverseViewProjections[i]);
        ++uncovered;
    }
    if (uncovered != 0)
    {
        float4 foreground = uncovered == count ? float4(0) : p.output[id.xy];
        p.output[id.xy] = foreground + sky / float(count);
    }
}
