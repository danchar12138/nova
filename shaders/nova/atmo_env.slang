// Renders the sky into an equirectangular environment map (same mapping as nova/env.slang) that the image based lighting prefilters.
// The sun disc is left out (the directional light lights the scene); the sky glow around it and the lit ground are in.
import nova.common;
import nova.atmosphere;

struct Params
{
    DescriptorHandle<StructuredBuffer<AtmosphereData>> atm;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<Texture2D<float4>> lutT;
    DescriptorHandle<Texture2D<float4>> lutMs;
    DescriptorHandle<SamplerState> samp;
    uint2 size;
    float observerHeight;   // meters above the world's y = 0 plane
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    AtmosphereData a = p.atm[0];
    AtmoLuts luts;
    luts.transmittance = p.lutT;
    luts.multiScatter = p.lutMs;
    luts.samp = p.samp;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float phi = (uv.x - 0.5) * 2.0 * kAtmPi;
    float theta = uv.y * kAtmPi;
    float s = sin(theta);
    float3 V = float3(sin(phi) * s, cos(theta), -cos(phi) * s);
    float r = observerRadius(a, p.observerHeight);
    ScatterOut o = integrateScattering(luts, a, float3(0, r, 0), V, a.sun.xyz, a.sunE.rgb, 1e9, 24, false, true, true);
    p.output[id.xy] = float4(o.L + a.night.rgb, 1.0);
}
