// One record per map in DirectionalShadowMaps.dataBuffer, packed by lib/nova/render/shadows.ts.
import nova.common;

struct ShadowData
{
    float4x4 viewProj; // column-major, world -> clip, standard Z [0,1]
    float farDepth, texelWorld, depthRange, blendStart;
    uint mapIndex, count;
    float normalBias, bias; // texels
    float softness, maxPenumbra, contactLength, contactThickness;
    uint clampSampler;
};

float interleavedGradientNoise(float2 p, uint frame)
{
    p += 5.588238 * float(frame & 63u);
    return frac(52.9829189 * frac(dot(p, float2(0.06711056, 0.00583715))));
}

float2 shadowTap(uint i, uint taps, float2 rotation)
{
    float angle = float(i) * 2.39996323;
    float2 v = float2(cos(angle), sin(angle)) * sqrt((float(i) + 0.5) / float(taps));
    return float2(v.x * rotation.x - v.y * rotation.y, dot(v, rotation.yx));
}

// Separable approximation to a uniform circular emitter. Integrate the projected
// disk marginal at texel boundaries. The cubic matches the central slope and both
// endpoints. At the limit of the 4x4 footprint the outer weights vanish continuously.
float4 shadowWeights(float phase, float radius)
{
    float3 t = (float3(-0.5, 0.5, 1.5) - phase) / 1.5;
    float slope = 3.0 / (3.14159265 * radius);
    float3 cdf = saturate(0.5 + t * (slope + t*t * (0.5 - slope)));
    return float4(cdf.x, cdf.yz - cdf.xy, 1.0 - cdf.z);
}

// A texel offset on an inclined receiver changes the receiver depth as well.
// Return depth-buffer units per texel from the orthographic world-to-clip axes.
float2 shadowSlope(ShadowData s, float3 normal, float size)
{
    float3 projected = mul(s.viewProj, float4(normal, 0.0)).xyz;
    float facing = projected.z * s.depthRange;
    if (abs(facing) < 1e-5) return float2(0.0);
    float2 plane = float2(-projected.x, projected.y) * (0.5 * size * s.texelWorld);
    return plane * (s.texelWorld / (facing * s.depthRange));
}

// Gather order is lower left, lower right, upper right, upper left. Offset is
// relative to the receiver, in texels, with map Y increasing downwards.
float4 shadowCompare(Texture2D<float> map, SamplerState sampler, float2 center, float size,
                     float depth, float2 offset, float2 slope)
{
    float2 x = clamp(center.x + float2(-0.5, 0.5), 0.5, size - 0.5) - center.x + offset.x;
    float2 y = clamp(center.y + float2(-0.5, 0.5), 0.5, size - 0.5) - center.y + offset.y;
    float4 receiver = saturate(depth + x.xyyx * slope.x + y.yyxx * slope.y);
    return step(receiver, map.GatherRed(sampler, center / size));
}

float compactShadow(Texture2D<float> map, SamplerState sampler, float2 texel, float size, float depth, float radius, float2 slope = float2(0.0))
{
    float2 corner = floor(texel - 0.5);
    float2 f = texel - 0.5 - corner;
    float4 wx = shadowWeights(f.x, radius), wy = shadowWeights(f.y, radius);
    float2 sum = 0;
    [unroll] for (uint i = 0; i < 4; ++i)
    {
        float2 center = corner + float2((i & 1) * 2, i & 2);
        float2 x = (i & 1) ? wx.zw : wx.xy;
        float2 y = (i & 2) ? wy.zw : wy.xy;
        float4 weights = x.xyyx * y.yyxx;
        float4 lit = shadowCompare(map, sampler, center, size, depth, center - texel, slope);
        sum += float2(dot(weights, lit), dot(weights, 1.0 - lit));
    }
    return sum.y == 0.0 ? 1.0 : sum.x / (sum.x + sum.y);
}

// Bilinear comparison in the depth map's lattice. Sampling filtered depths instead
// would create fictitious blockers where two silhouettes meet.
float shadowSample(Texture2D<float> map, SamplerState sampler, float2 texel, float size, float depth, float2 slope = float2(0.0), float2 offset = float2(0.0))
{
    float2 origin = floor(texel - 0.5);
    float2 f = texel - 0.5 - origin;
    float4 v = shadowCompare(map, sampler, origin + 1.0, size, depth, offset + 0.5 - f, slope);
    return lerp(lerp(v.w, v.z, f.x), lerp(v.x, v.y, f.x), f.y);
}

// Single-map entry point for projects with a different cascade selection or blending policy.
float shadowMapVisibility(ShadowData s, float3 position, float3 normal, float2 rotation, float lightRadius,
                          bool lite, float filterRadius)
{
    float3 p = position + normal * (s.normalBias * s.texelWorld);
    float4 clip = mul(s.viewProj, float4(p, 1.0));
    float2 uv = float2(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    float depth = clip.z - s.bias * s.texelWorld / s.depthRange;
    if (any(uv < 0.0) || any(uv > 1.0) || depth > 1.0 || depth <= 0.0)
        return 1.0;
    Texture2D<float> map = DescriptorHandle<Texture2D<float>>(uint2(NonUniformResourceIndex(s.mapIndex), 0));
    uint width, height;
    map.GetDimensions(width, height);
    float size = float(width);
    float2 slope = shadowSlope(s, normal, size);
    float radius = filterRadius;
    bool variable = !lite && s.softness > 0.0;
    float scale = variable ? tan(lightRadius) * s.softness / s.texelWorld : 0.0;
    if (variable) radius = 1.5;
    if (variable && s.maxPenumbra > 1.5 && scale * (depth * s.depthRange) > 1.5)
    {
        float searchRadius = min(s.maxPenumbra, max(3.0, scale * (depth * s.depthRange)));
        float blockerSum = 0.0, blockerCount = 0.0;
        for (uint i = 0; i < 16; i++)
        {
            // Keep the central ray even when a remote caster expands the search disk beyond a thin local blocker.
            // Probe the outer ring in every octant. Otherwise a missed distant edge
            // switches abruptly from the wide filter to an entirely lit footprint.
            float a = (float(i & 7u) + 0.5) * (3.14159265 / 4.0);
            float2 v = float2(cos(a), sin(a));
            float2 outer = float2(v.x * rotation.x - v.y * rotation.y, dot(v, rotation.yx));
            float2 o = (i == 0 ? float2(0.0) : i < 8 ? shadowTap(i - 1, 7, rotation) * 0.68 : outer * 0.96) * searchRadius;
            int2 cell = int2(clamp(uv * size + o, 0.0, size - 1.0));
            float d = map.Load(int3(cell, 0));
            float z = saturate(depth + dot(float2(cell) + 0.5 - uv * size, slope));
            if (d < z)
            {
                blockerSum += z - d;
                blockerCount += 1.0;
            }
        }
        // A sparse search can miss a one-texel blocker. Still evaluate the local footprint.
        float blockerDistance = (blockerSum / max(1.0, blockerCount)) * s.depthRange;
        radius = clamp(blockerDistance * scale, 1.5, s.maxPenumbra);
    }
    SamplerState sampler = samplerState(s.clampSampler);
    float2 texel = uv * size;
    float compact = 0.0;
    if (radius >= 1.5 && radius < 2.25)
    {
        compact = compactShadow(map, sampler, texel, size, depth, min(radius, 1.8), slope);
        if (radius <= 1.8) return compact;
    }
    float lit = 0.0;
    // Invert the projected unit-disk CDF at the 20 equal-area bin centers. Pair X/Y
    // strata to spread the projected samples across oblique edges too. Quarter turns
    // and opposites complete the disk, preserving its center without temporal noise.
    const float2 disk[] = { float2(0.03928001, 0.44737593), float2(0.11808473, 0.87833945),
                            float2(0.19764395, -0.27853397), float2(0.36146227, -0.74326282),
                            float2(0.53767417, 0.63470459) };
    uint pairs = lite ? 2u : 10u;
    for (uint i = 0; i < pairs; i++)
    {
        float2 v = disk[i % 5u];
        if (i >= 5u) v = float2(-v.y, v.x);
        float2 o = (lite ? shadowTap(i, pairs, rotation) : float2(v.x * rotation.x - v.y * rotation.y, dot(v, rotation.yx))) * radius;
        lit += shadowSample(map, sampler, texel + o, size, depth, slope, o);
        lit += shadowSample(map, sampler, texel - o, size, depth, slope, -o);
    }
    float wide = lit / float(2 * pairs);
    return radius < 1.5 ? wide : lerp(compact, wide, smoothstep(1.8, 2.25, radius));
}

float shadowVisibility(StructuredBuffer<ShadowData> maps, float3 position, float3 normal, float viewDepth,
                       float2 pixel, uint frame, float lightRadius, bool lite, float filterRadius)
{
    uint count = maps[0].count;
    uint c = 0;
    while (c < count)
    {
        if (viewDepth <= maps[c].farDepth) break;
        c++;
    }
    if (c == count) return 1.0;
    ShadowData s = maps[c];
    // Keep the quadrature fixed in light space, independent of pixel motion and frame.
    float2 rotation = float2(1, 0);
    float vis = shadowMapVisibility(s, position, normal, rotation, lightRadius, lite, filterRadius);
    if (c + 1 < count && viewDepth > s.blendStart)
    {
        float other = shadowMapVisibility(maps[c + 1], position, normal, rotation, lightRadius, lite, filterRadius);
        vis = lerp(vis, other, smoothstep(s.blendStart, s.farDepth, viewDepth));
    }
    return vis;
}

// World position, unit offset normal, positive camera depth in meters, pixel location, pattern phase and light radius in radians.
float sunShadow(StructuredBuffer<ShadowData> maps, float3 position, float3 normal, float viewDepth, float2 pixel, uint frame, float sunAngularRadius)
{
    return shadowVisibility(maps, position, normal, viewDepth, pixel, frame, sunAngularRadius, false, 1.8);
}

float sunShadowLite(StructuredBuffer<ShadowData> maps, float3 position, float3 normal, float viewDepth, float2 pixel, uint frame)
{
    return shadowVisibility(maps, position, normal, viewDepth, pixel, frame, 0.0, true, 1.5);
}

// Screen space contact shadow: marches from `position` toward the light through the linear depth buffer (meters along the view axis).
// Returns 0 when something thin enough sits in the way within `length` meters.
float contactShadow(Texture2D<float> linearDepth, FrameData f, float3 position, float3 normal, float3 toLight, float length, float thickness, float2 pixel)
{
    float jitter = interleavedGradientNoise(pixel, f.frameIndex);
    float3 origin = position + normal * 0.01;
    for (int i = 1; i <= 14; i++)
    {
        float t = (float(i) - 1.0 + jitter) / 14.0 * length + 0.02;
        float3 q = origin + toLight * t;
        float4 clip = mul(f.viewProj, float4(q, 1.0));
        if (clip.w <= 1e-4)
            break;
        float2 ndc = clip.xy / clip.w;
        float2 uv = float2(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
        if (any(uv < 0.0) || any(uv > 1.0))
            break;
        float sceneZ = linearDepth.Load(int3(int2(uv * f.screen.xy), 0));
        float rayZ = clip.w;   // distance along the view axis
        float diff = rayZ - sceneZ;
        if (sceneZ > 0.0 && diff > 0.01 + 0.004 * rayZ && diff < thickness)
            return 0.0;
    }
    return 1.0;
}
