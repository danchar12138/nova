// nova/ssr: hierarchical screen space reflections. Trace without a capture, or sample a current or previous image.
// The ray is marched through the Hi-Z pyramid of the depth buffer (reverse z: larger = nearer, every level keeps the nearest value of
// its 2x2 texels), skipping empty cells at coarse levels and descending to level 0 near surfaces. Table layout (ByteAddressBuffer):
// uint level texture indices [0 .. 7] (level 0 is the depth buffer itself), uint level count, uint previous color texture, uint steps,
// float ray length, float2 captured color shift, float2 depth shift in pixels, float exposure multiplier captured with previous color.
import nova.common;
import nova.pbr;
import nova.sampling;

static const uint kSsrMaxLevels = 8;

struct SsrResult
{
    float4 color;   // rgb: radiance, a: confidence 0..1
};

struct SsrHit
{
    float2 pixel;  // continuous pixel coordinates of the hit, before rounding to a visibility texel
    float depth;   // current reverse Z
    float weight;  // zero when the ray missed
};

float hizLoad(ByteAddressBuffer table, uint level, int2 cell)
{
    Texture2D<float> t = DescriptorHandle<Texture2D<float>>(uint2(NonUniformResourceIndex(table.Load(level * 4)), 0));
    return t.Load(int3(cell, 0));
}

/// Traces one reflection ray from `position` along `dir` (unit). `size` is the render size in pixels.
SsrHit traceSsrHit(ByteAddressBuffer table, FrameData f, float3 position, float3 geometricNormal, float3 dir, float2 size)
{
    SsrHit r = (SsrHit)0;
    uint levels = min(table.Load(kSsrMaxLevels * 4), kSsrMaxLevels);
    uint maxSteps = table.Load((kSsrMaxLevels + 2) * 4);
    float maxDistance = asfloat(table.Load((kSsrMaxLevels + 3) * 4));
    if (levels == 0) return r;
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
            // A parallel ray never crosses this pair of cell boundaries, including on integer coordinates.
            float tx = d.x == 0.0 ? 1e30 : (bound.x - s0.x) / d.x;
            float ty = d.y == 0.0 ? 1e30 : (bound.y - s0.y) / d.y;
            float tExit = min(tx, ty);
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

    r.pixel = (s0 + d * t).xy;
    r.depth = hitDepth;
    r.weight = saturate(1.0 - t / max(span, 1.0) * 0.5);
    return r;
}

float2 ssrNdc(SsrHit hit, float2 size)
{
    return hit.pixel / size * float2(2, -2) + float2(-1, 1);
}

/// Reverse Z is affine in screen coordinates. Solve in homogeneous coordinates so a triangle
/// may straddle the previous near plane. A degenerate projection has no usable slope.
float2 ssrDepthSlope(float4 a, float4 b, float4 c, float2 size)
{
    float3 ab = b.xyz * a.w - a.xyz * b.w;
    float3 ac = c.xyz * a.w - a.xyz * c.w;
    float3 n = cross(ab, ac);
    return abs(n.z) > 1e-16 ? -n.xy / n.z * float2(2,-2) / size : float2(0,0);
}

/// Sample a previous clip position supplied by the project or reconstructed from visibility.
/// Alpha stores sqrt(reverse Z) or -1 for a capture without depth. Reject disoccluded taps individually.
SsrResult sampleSsr(ByteAddressBuffer table, float2 size, SsrHit hit, float4 pc, float2 depthSlope)
{
    SsrResult r = (SsrResult)0;
    if (!(hit.weight > 0.0 && pc.w > 1e-3 && pc.z > 0.0)) return r;
    uint prevColor = table.Load((kSsrMaxLevels + 1) * 4);
    if (prevColor == kInvalid) return r;
    float4 shift = asfloat(table.Load4((kSsrMaxLevels + 4) * 4));
    float exposure = asfloat(table.Load((kSsrMaxLevels + 9) * 4));
    if (!(exposure > 0)) return r;
    float2 puv = (pc.xy / pc.w) * float2(0.5, -0.5) + 0.5 + shift.xy / size;
    if (!all(puv >= 0.0 && puv <= 1.0)) return r;
    float2 grid = puv * size - 0.5;
    float2 fracPx = frac(grid);
    float4 sum = 0;
    [unroll]
    for (uint i = 0; i < 4; i++)
    {
        int2 offset = int2(i & 1, i >> 1);
        int2 texel = clamp(int2(floor(grid)) + offset, int2(0), int2(size) - 1);
        float4 tap = texture2D(prevColor).Load(int3(texel, 0));
        float2 w = lerp(1.0 - fracPx, fracPx, float2(offset));
        float expected = pc.z / pc.w + dot(float2(texel) - grid + shift.xy - shift.zw, depthSlope);
        // Squaring a rounded half introduces up to ~0.1% relative error. Allow a little projection error.
        if (tap.a < 0 || (expected > 0 && abs(tap.a * tap.a - expected) <= 0.002 * expected))
            sum += float4(tap.rgb, 1) * (w.x * w.y);
    }
    if (sum.a <= 1e-4) return r;
    float2 edge = saturate((0.5 - abs(puv - 0.5)) * 8.0);
    // A valid majority carries the full reconstruction even on steep moving surfaces.
    // Suppress isolated low-weight taps near disocclusions.
    r.color = float4(sum.rgb / (sum.a * exposure), edge.x * edge.y * hit.weight * smoothstep(0.0, 0.5, sum.a));
    return r;
}

/// Reflection of a surface: one ray sampled from the GGX visible normals (like the ray traced reflections), marched in screen space.
/// Zero weight on miss. The caller chooses the lighting fallback.
SsrHit ssrReflectionHit(ByteAddressBuffer table, FrameData f, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, float2 stratum)
{
    SsrHit none = (SsrHit)0;
    float3 dir = reflect(-viewDir, normal);
    if (roughness > 0.04)
    {
        float3 tn, tb;
        orthonormalBasis(normal, tn, tb);
        float3 ve = float3(dot(viewDir, tn), dot(viewDir, tb), dot(viewDir, normal));
        float3 hl = sampleGgxVndf(ve, roughness * roughness, stratum);
        dir = reflect(-viewDir, tn * hl.x + tb * hl.y + normal * hl.z);
    }
    if (dot(dir, geometricNormal) <= 0.0)
        return none;
    return traceSsrHit(table, f, position, geometricNormal, dir, f.screen.xy);
}
