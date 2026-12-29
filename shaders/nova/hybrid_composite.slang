// Hybrid renderer, after the denoiser: radiance = denoised diffuse * diffuse factor + denoised specular * specular factor + emission,
// written over the noisy image the resolve pass left in the HDR target. Pixels the denoiser skipped (sky, unlit, debug views) keep what the resolve wrote.
import nova.common;
import nova.hybrid;
import nova.haze;

struct Params
{
    DescriptorHandle<Texture2D<float4>> diffuse;
    DescriptorHandle<Texture2D<float4>> specular;
    DescriptorHandle<Texture2D<float4>> diffuseFactor;
    DescriptorHandle<Texture2D<float4>> specularFactor;
    DescriptorHandle<Texture2D<float4>> emission;
    DescriptorHandle<Texture2D<float4>> viewZ;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    uint applyExposure;
    uint sigma;
    uint coverage; // 0 point, 1 integrated, >1 number of separate projection layers
    uint haze;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<StructuredBuffer<uint>> layers;
    DescriptorHandle<Texture2D<float4>> sun;
    DescriptorHandle<Texture2D<float4>> shadow;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
};
ConstantBuffer<Params> p : register(b0);

// SIGMA can favor short blockers where several distances overlap. Correct the mean
// against binary visibility and reuse the same tile for two linear visibility sums.
// The inner five taps in each dimension give a 5x5 window inside the 9x9 window.
struct ShadowStats
{
    float residual;
    float2 resolved; // outer, inner
    float support;
    float2 depth;  // -min, max. Missing samples force the minimum to zero.
    float2 radius; // -min, max over blockers only
};
groupshared ShadowStats samples[16][16];
groupshared ShadowStats rows[16][8];

ShadowStats mergeStats(ShadowStats a, ShadowStats b, uint j)
{
    a.residual += b.residual;
    a.resolved += b.resolved * float2(1.0, (j >= 2 && j <= 6) ? 1.0 : 0.0);
    a.support += b.support;
    a.depth = max(a.depth, b.depth);
    a.radius = max(a.radius, b.radius);
    return a;
}

float shadowCorrection(int2 pixel, uint2 tid)
{
    for (uint y = tid.y; y < 16; y += 8)
    for (uint x = tid.x; x < 16; x += 8)
    {
        int2 c = pixel - int2(tid) + int2(x, y) - 4;
        ShadowStats stats = (ShadowStats)0;
        stats.radius.x = -32.0;
        if (all(uint2(c) < p.size))
        {
            float radius = p.sun.Load(int3(c, 0)).w;
            if (radius != 0.0)
            {
                float v = p.shadow.Load(int3(c, 0)).x;
                float z = abs(p.viewZ.Load(int3(c, 0)).x);
                stats.resolved = v * v;
                stats.residual = (radius < 0.0 ? 1.0 : 0.0) - v * v;
                stats.support = saturate((radius - 2.0) * 0.25);
                stats.depth = float2(-z, z);
                if (radius > 0.0) stats.radius = float2(-radius, radius);
            }
        }
        samples[y][x] = stats;
    }
    GroupMemoryBarrierWithGroupSync();
    for (uint y = tid.y; y < 16; y += 8)
    {
        ShadowStats row = samples[y][tid.x];
        row.resolved.y = 0;
        for (uint j = 1; j <= 8; j++) row = mergeStats(row, samples[y][tid.x + j], j);
        rows[y][tid.x] = row;
    }
    GroupMemoryBarrierWithGroupSync();
    ShadowStats total = rows[tid.y][tid.x];
    total.resolved.y = 0;
    for (uint j = 1; j <= 8; j++) total = mergeStats(total, rows[tid.y + j][tid.x], j);
    if (total.depth.x >= 0.0) return 0.0;
    // Only mixed depths need a bias correction. Both terms fade across receiver gaps.
    float2 r = total.radius;
    float mixed = smoothstep(0.2, 0.6, (r.y + r.x) / max(r.y, 1.0));
    float continuous = saturate(2.0 - 50.0 * (total.depth.y + total.depth.x) / total.depth.y);
    float center = samples[tid.y + 4][tid.x + 4].resolved.x;
    // Guide stores half the projected radius. The nearest hit bounds the filter;
    // r.y is zero for all-sky tiles. Preserve high contrast and limit relative
    // changes in the dark and bright tails before adding the mixed-depth term.
    float broad = smoothstep(2.0, 4.0, min(-r.x, r.y));
    float mean = lerp(total.resolved.y / 25.0, total.resolved.x / 81.0, smoothstep(4.0, 9.0, -r.x));
    float adjust = (mean - center) * broad;
    adjust *= 1.0 - smoothstep(0.06, 0.18, abs(adjust));
    adjust = clamp(adjust, -0.25 * (1.0 - center), 0.25 * center);
    return continuous * (adjust + mixed * saturate(total.support / 16.0) * total.residual * (0.55 / 81.0));
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID, uint3 tid : SV_GroupThreadID)
{
    // All lanes, including the partial groups at the edges, must reach both barriers.
    float correction = 0;
    if (p.sigma != 0) correction = shadowCorrection(int2(id.xy), tid.xy);
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    if (p.viewZ.Load(int3(id.xy, 0)).x > 1e29)
        return;
    float3 d = nrdYCoCgToLinear(p.diffuse.Load(int3(id.xy, 0)).xyz) * p.diffuseFactor.Load(int3(id.xy, 0)).rgb;
    float3 s = nrdYCoCgToLinear(p.specular.Load(int3(id.xy, 0)).xyz) * p.specularFactor.Load(int3(id.xy, 0)).rgb;
    float exposure = p.applyExposure != 0 ? sceneExposure(p.frame[0], p.exposureState) : 1.0;
    float3 direct = 0;
    if (p.sigma != 0)
    {
        float visibility = p.shadow.Load(int3(id.xy, 0)).x;
        // Do not inject shadow into a fully lit pixel or light into a resolved umbra.
        float interior = saturate(32.0 * min(visibility, 1.0 - visibility));
        direct = p.sun.Load(int3(id.xy, 0)).rgb * saturate(visibility * visibility + correction * interior);
    }
    float3 primary = (d + s + direct) * exposure + p.emission.Load(int3(id.xy, 0)).rgb;
    if (p.coverage != 0 && p.haze != kInvalid)
        primary = hazeRadiance(p.haze, p.linearClamp, primary, abs(p.viewZ.Load(int3(id.xy, 0)).x),
                               (float2(id.xy) + 0.5) / float2(p.size), exposure);
    if (p.coverage > 1)
    {
        // Last projection always owns the guide. Other projections can share its centroid.
        for (uint i = 0; i + 1 < p.coverage; ++i)
        {
            RWTexture2D<float4> layer = DescriptorHandle<RWTexture2D<float4>>(uint2(p.layers[i], 0));
            if (layer[id.xy].a < 0) layer[id.xy] = float4(primary, 1.0);
        }
    }
    else if (p.coverage != 0)
    {
        float4 other = p.output[id.xy];
        primary = other.rgb + other.a * primary;
    }
    p.output[id.xy] = float4(primary, 1.0);
}
