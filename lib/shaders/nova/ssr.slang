// nova/ssr: hierarchical screen space reflections for GPUs without ray tracing (and for renderer.rayTracedReflections = false).
// The ray is marched through the Hi-Z pyramid of the depth buffer (reverse z: larger = nearer, every level keeps the nearest value of
// its 2x2 texels), skipping empty cells at coarse levels and descending to level 0 near surfaces. The color found is read from the
// previous frame's image, reprojected, so the lighting of the hit point needs no extra shading. Table layout (ByteAddressBuffer):
// uint level texture indices [0 .. 7] (level 0 is the depth buffer itself), uint level count, uint previous color texture, uint steps,
// float ray length, float exposure multiplier captured with previous color.
import nova.common;
import nova.pbr;
import nova.sampling;

static const uint kSsrMaxLevels = 8;

struct SsrResult
{
    float4 color;   // rgb: radiance, a: confidence 0..1
};

float hizLoad(ByteAddressBuffer table, uint level, int2 cell)
{
    Texture2D<float> t = DescriptorHandle<Texture2D<float>>(uint2(NonUniformResourceIndex(table.Load(level * 4)), 0));
    return t.Load(int3(cell, 0));
}

/// Traces one reflection ray from `position` along `dir` (unit). `size` is the render size in pixels.
SsrResult traceSsr(uint tableIndex, FrameData f, float3 position, float3 geometricNormal, float3 dir, float2 size, SamplerState samp)
{
    SsrResult r;
    r.color = float4(0, 0, 0, 0);
    ByteAddressBuffer table = rawBuffer(tableIndex);
    uint levels = min(table.Load(kSsrMaxLevels * 4), kSsrMaxLevels);
    uint prevColor = table.Load((kSsrMaxLevels + 1) * 4);
    uint maxSteps = table.Load((kSsrMaxLevels + 2) * 4);
    float maxDistance = asfloat(table.Load((kSsrMaxLevels + 3) * 4));
    if (levels == 0 || prevColor == kInvalid)
        return r;
    float capturedExposure = asfloat(table.Load((kSsrMaxLevels + 4) * 4));
    if (!(capturedExposure > 0.0))
        return r;
    float3 origin = position + geometricNormal * (2e-3 + 1e-4 * length(position - f.cameraPosition.xyz));
    float4 c0 = mul(f.viewProj, float4(origin, 1.0));
    float4 c1 = mul(f.viewProj, float4(origin + dir * maxDistance, 1.0));
    if (c0.w <= 1e-3)
        return r;
    if (c1.w < 0.05)
    {
        // The ray leaves through the camera plane: stop it just in front of it.
        float k = (c0.w - 0.05) / max(c0.w - c1.w, 1e-6);
        c1 = lerp(c0, c1, k);
    }
    float3 n0 = c0.xyz / c0.w, n1 = c1.xyz / c1.w;   // xy: ndc, z: reverse-z depth (near / view depth)
    float3 s0 = float3((n0.xy * float2(0.5, -0.5) + 0.5) * size, n0.z);
    float3 s1 = float3((n1.xy * float2(0.5, -0.5) + 0.5) * size, n1.z);
    float3 d = s1 - s0;
    float span = max(abs(d.x), abs(d.y));
    if (span < 1.0)
        return r;
    d /= span;   // one pixel of screen movement per unit of t
    float tMax = span;
    // Start one pixel along the ray so the surface that emits it is not hit.
    float t = 1.5;
    uint level = 0;
    bool hit = false;
    float hitDepth = 0.0;
    for (uint i = 0; i < maxSteps && t < tMax; i++)
    {
        float3 p = s0 + d * t;
        if (p.x < 0.0 || p.y < 0.0 || p.x >= size.x || p.y >= size.y || p.z <= 0.0)
            break;
        float cellSize = float(1u << level);
        int2 cell = int2(floor(p.xy / cellSize));
        float hz = hizLoad(table, level, cell);
        if (p.z >= hz)
        {
            // The ray is in front of everything in this cell: move to where it leaves the cell or reaches the nearest depth.
            float2 bound = (float2(cell) + float2(d.x > 0.0 ? 1.0 : 0.0, d.y > 0.0 ? 1.0 : 0.0)) * cellSize;
            float2 tb = (bound - s0.xy) / float2(abs(d.x) > 1e-6 ? d.x : 1e-6, abs(d.y) > 1e-6 ? d.y : 1e-6);
            float tExit = min(tb.x, tb.y);
            float tz = d.z < -1e-9 ? (hz - s0.z) / d.z : 1e30;
            t = max(min(tExit, tz), t) + 1e-3 * cellSize;
            level = min(level + 1, levels - 1);
        }
        else if (level > 0)
        {
            level--;
        }
        else
        {
            // At the finest level the ray is behind the nearest surface of this pixel: accept it if it is not far behind (thickness).
            float zRay = 1.0 / max(p.z, 1e-9), zSurface = 1.0 / max(hz, 1e-9);
            if (zRay - zSurface < max(0.15 * zSurface, 0.3))
            {
                hit = true;
                hitDepth = hz;
                break;
            }
            t += 1.0;
        }
    }
    if (!hit)
        return r;

    // Where the hit was in the previous frame: world position from the current depth, then the previous view projection.
    float2 hitPixel = (s0 + d * t).xy;
    float2 ndc = (hitPixel / size) * float2(2, -2) + float2(-1, 1);
    float4 world = mul(f.invViewProj, float4(ndc, hitDepth, 1.0));
    float3 w = world.xyz / world.w;
    float4 pc = mul(f.prevViewProj, float4(w, 1.0));
    if (pc.w <= 1e-3)
        return r;
    float2 puv = (pc.xy / pc.w) * float2(0.5, -0.5) + 0.5;
    if (any(puv < 0.0) || any(puv > 1.0))
        return r;
    float3 color = texture2D(prevColor).SampleLevel(samp, puv, 0).rgb / capturedExposure;
    // Confidence: fades near the screen border and for rays that travelled far.
    float2 edge = saturate((0.5 - abs(puv - 0.5)) * 8.0);
    float travel = saturate(1.0 - t / max(span, 1.0) * 0.5);
    r.color = float4(color, edge.x * edge.y * travel);
    return r;
}

/// Reflection of a surface: one ray sampled from the GGX visible normals (like the ray traced reflections), marched in screen space.
/// a = 0 when the ray left the screen or hit nothing: the lighting then uses the environment and the probes.
SsrResult ssrReflection(uint tableIndex, FrameData f, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, uint2 pixel, SamplerState samp)
{
    SsrResult none;
    none.color = float4(0, 0, 0, 0);
    Rng rng = makeRng(pixel, f.frameIndex);
    float3 dir = reflect(-viewDir, normal);
    if (roughness > 0.04)
    {
        float3 tn, tb;
        orthonormalBasis(normal, tn, tb);
        float3 ve = float3(dot(viewDir, tn), dot(viewDir, tb), dot(viewDir, normal));
        float3 hl = sampleGgxVndf(ve, roughness * roughness, float2(nextFloat(rng), nextFloat(rng)));
        dir = reflect(-viewDir, tn * hl.x + tb * hl.y + normal * hl.z);
    }
    if (dot(dir, geometricNormal) <= 0.0)
        return none;
    return traceSsr(tableIndex, f, position, geometricNormal, dir, f.screen.xy, samp);
}
