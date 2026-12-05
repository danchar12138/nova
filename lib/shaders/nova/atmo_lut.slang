// Atmosphere look-up tables (lib/nova/render/atmosphere.ts): `transmittance` and `multiscatter` depend only on the atmosphere settings and are
// rebuilt when those change; `skyview` is rebuilt every frame for the current camera height and sun direction.
import nova.common;
import nova.atmosphere;

struct Params
{
    DescriptorHandle<StructuredBuffer<AtmosphereData>> atm;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<Texture2D<float4>> lutT;    // transmittance (read by multiscatter and skyview)
    DescriptorHandle<Texture2D<float4>> lutMs;   // multiple scattering (read by skyview)
    DescriptorHandle<SamplerState> samp;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void transmittance(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    AtmosphereData a = p.atm[0];
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float r, mu;
    transmittanceParams(a, float2(fromSubUvsToUnit(uv.x, float(p.size.x)), fromSubUvsToUnit(uv.y, float(p.size.y))), r, mu);
    p.output[id.xy] = float4(computeTransmittance(a, r, mu), 1.0);
}

// One thread per texel integrates 64 directions over the sphere (Hillaire 2020, section 5.5).
[shader("compute")]
[numthreads(8, 8, 1)]
void multiscatter(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    AtmosphereData a = p.atm[0];
    AtmoLuts luts;
    luts.transmittance = p.lutT;
    luts.multiScatter = p.lutT;   // not read: useMs is false
    luts.samp = p.samp;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    uv = float2(fromSubUvsToUnit(uv.x, float(p.size.x)), fromSubUvsToUnit(uv.y, float(p.size.y)));
    float sunCos = uv.x * 2.0 - 1.0;
    float r = lerp(a.radii.x, a.radii.y, uv.y);
    r = max(r, a.radii.x + 0.0005);
    float3 P = float3(0, r, 0);
    float3 S = float3(sqrt(max(1.0 - sunCos * sunCos, 0.0)), sunCos, 0);
    float3 lum = float3(0, 0, 0);
    float3 fms = float3(0, 0, 0);
    const int kSide = 8;
    for (int i = 0; i < kSide; i++)
    {
        for (int j = 0; j < kSide; j++)
        {
            float u = (float(i) + 0.5) / float(kSide);
            float v = (float(j) + 0.5) / float(kSide);
            float cosT = 1.0 - 2.0 * u;
            float sinT = sqrt(max(1.0 - cosT * cosT, 0.0));
            float phi = 2.0 * kAtmPi * v;
            float3 V = float3(sinT * cos(phi), cosT, sinT * sin(phi));
            ScatterOut o = integrateScattering(luts, a, P, V, S, float3(1, 1, 1), 1e9, 20, true, false, true);
            lum += o.L;
            fms += o.msAs1;
        }
    }
    const float kInvDirs = 1.0 / float(kSide * kSide);
    lum *= kInvDirs;
    fms *= kInvDirs;
    // Sum of the geometric series of all higher scattering orders.
    float3 psi = lum / (float3(1, 1, 1) - fms);
    p.output[id.xy] = float4(psi * a.ground.w, 1.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void skyview(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    AtmosphereData a = p.atm[0];
    FrameData f = p.frame[0];
    AtmoLuts luts;
    luts.transmittance = p.lutT;
    luts.multiScatter = p.lutMs;
    luts.samp = p.samp;
    float viewHeight = observerRadius(a, f.cameraPosition.y);
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float viewZenithCos, lightViewCos;
    skyViewParams(a, viewHeight, uv, viewZenithCos, lightViewCos);
    float sunCos = a.sun.y;
    float3 S = float3(sqrt(max(1.0 - sunCos * sunCos, 0.0)), sunCos, 0);
    float sinV = sqrt(max(1.0 - viewZenithCos * viewZenithCos, 0.0));
    float3 V = float3(sinV * lightViewCos, viewZenithCos, sinV * sqrt(max(1.0 - lightViewCos * lightViewCos, 0.0)));
    ScatterOut o = integrateScattering(luts, a, float3(0, viewHeight, 0), V, S, a.sunE.rgb, 1e9, 32, false, true, true);
    p.output[id.xy] = float4(o.L, 1.0);
}
