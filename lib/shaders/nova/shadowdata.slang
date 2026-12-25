// One record per map in DirectionalShadowMaps.dataBuffer, packed by lib/nova/render/shadows.ts.
import nova.common;

struct ShadowData
{
    float4x4 viewProj; // column-major, world -> clip, standard Z [0,1]
    float farDepth, texelWorld, depthRange, blendStart;
    uint mapIndex, count;
    float normalBias, bias; // texels
    float softness, maxPenumbra, contactLength, contactThickness;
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
    float radius = filterRadius;
    if (!lite && s.softness > 0.0)
    {
        float scale = tan(lightRadius) * s.softness / s.texelWorld;
        float searchRadius = min(s.maxPenumbra, max(3.0, scale * (depth * s.depthRange)));
        float blockerSum = 0.0, blockerCount = 0.0;
        for (uint i = 0; i < 16; i++)
        {
            // Keep the central ray even when a remote caster expands the search disk beyond a thin local blocker.
            float2 o = i == 0 ? float2(0.0) : shadowTap(i - 1, 15, rotation) * searchRadius;
            float d = map.Load(int3(int2(clamp(uv * size + o, 0.0, size - 1.0)), 0));
            if (d < depth)
            {
                blockerSum += depth - d;
                blockerCount += 1.0;
            }
        }
        if (blockerCount < 0.5) return 1.0;
        float blockerDistance = (blockerSum / blockerCount) * s.depthRange;
        radius = clamp(blockerDistance * scale, 1.5, s.maxPenumbra);
    }
    float lit = 0.0;
    uint taps = lite ? 4u : 16u;
    for (uint i = 0; i < taps; i++)
    {
        float2 o = shadowTap(i, taps, rotation) * radius;
        int2 tc = int2(clamp(uv * size + o, 0.0, size - 1.0));
        lit += map.Load(int3(tc, 0)) >= depth ? 1.0 : 0.0;
    }
    return lit / float(taps);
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
    float angle = interleavedGradientNoise(pixel, frame) * 6.2831853;
    float2 rotation = float2(cos(angle), sin(angle));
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
