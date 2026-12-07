// Sun shadow data shared by nova/shadow.slang (writer) and nova/resolve.slang (reader). Layout: lib/nova/render/shadows.ts.
import nova.common;

static const uint kCascades = 4;

struct ShadowData
{
    float4x4 viewProj[4];   // world -> cascade clip space (orthographic, depth 0..1, standard Z)
    float4 splits;          // far view depth of each cascade
    float4 texelWorld;      // world size of one shadow texel per cascade
    float4 depthRange;      // world length of the 0..1 depth range per cascade
    uint4 maps;             // srv index of each cascade's depth map
    float4 params;          // x = normal bias (texels), y = depth bias (texels), z = map size, w = cascade count (0: no shadows)
    float4 extra;           // x = contact shadow length (m, 0 = off), y = contact thickness (m), z = PCSS softness scale (0 = fixed filter), w = widest penumbra (texels)
};

float interleavedGradientNoise(float2 p, uint frame)
{
    p += 5.588238 * float(frame & 63u);
    return frac(52.9829189 * frac(dot(p, float2(0.06711056, 0.00583715))));
}

// Fraction of the sun light that reaches `position` (1 = lit). `viewDepth` is the distance along the camera forward axis,
// `sunAngularRadius` the sun angular radius in radians (PCSS: penumbra = blocker distance times the light angular size).
float sunShadow(ShadowData s, float3 position, float3 normal, float viewDepth, float2 pixel, uint frame, float sunAngularRadius)
{
    if (s.params.w < 0.5)
        return 1.0;
    uint c = 0;
    while (c < 3 && viewDepth > s.splits[c])
        c++;
    if (viewDepth > s.splits[c])
        return 1.0;
    float texel = s.texelWorld[c];
    float3 p = position + normal * (s.params.x * texel);
    float4 clip = mul(s.viewProj[c], float4(p, 1.0));
    float2 uv = float2(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    float depth = clip.z - s.params.y * texel / s.depthRange[c];
    if (any(uv < 0.0) || any(uv > 1.0) || depth > 1.0)
        return 1.0;
    Texture2D<float> map = DescriptorHandle<Texture2D<float>>(uint2(NonUniformResourceIndex(s.maps[c]), 0));
    float size = s.params.z;
    float angle = interleavedGradientNoise(pixel, frame) * 6.2831853;
    float2 rot = float2(cos(angle), sin(angle));
    float radius = 1.8;
    if (s.extra.z > 0.0)
    {
        // Percentage closer soft shadows: find the average blocker depth, then widen the filter with the distance to it.
        float searchRadius = min(s.extra.w, max(3.0, tan(sunAngularRadius) * s.depthRange[c] / texel * s.extra.z));
        float blockerSum = 0.0;
        float blockerCount = 0.0;
        for (int i = 0; i < 16; i++)
        {
            float r = sqrt((float(i) + 0.5) / 16.0) * searchRadius;
            float a = float(i) * 2.39996323;
            float2 o = float2(cos(a), sin(a)) * r;
            o = float2(o.x * rot.x - o.y * rot.y, o.x * rot.y + o.y * rot.x);
            float d = map.Load(int3(int2(clamp(uv * size + o, 0.0, size - 1.0)), 0));
            if (d < depth)
            {
                blockerSum += d;
                blockerCount += 1.0;
            }
        }
        if (blockerCount < 0.5)
            return 1.0;
        float blockerDistance = (depth - blockerSum / blockerCount) * s.depthRange[c];
        radius = clamp(blockerDistance * 2.0 * tan(sunAngularRadius) * s.extra.z / texel * 0.5, 1.5, s.extra.w);
    }
    float lit = 0.0;
    static const int kTaps = 16;
    for (int i = 0; i < kTaps; i++)
    {
        float r = sqrt((float(i) + 0.5) / float(kTaps)) * radius;
        float a = float(i) * 2.39996323;
        float2 o = float2(cos(a), sin(a)) * r;
        o = float2(o.x * rot.x - o.y * rot.y, o.x * rot.y + o.y * rot.x);
        int2 tc = int2(clamp(uv * size + o, 0.0, size - 1.0));
        lit += map.Load(int3(tc, 0)) >= depth ? 1.0 : 0.0;
    }
    return lit / float(kTaps);
}

// Cheap version of sunShadow for the maps that only hold the casters outside the ray tracing structure (vegetation), which the ray traced
// sun shadow is multiplied with: a fixed 1.5 texel filter of 4 rotated taps (the TAA / denoiser averages the dither), no PCSS search.
float sunShadowLite(ShadowData s, float3 position, float3 normal, float viewDepth, float2 pixel, uint frame)
{
    if (s.params.w < 0.5)
        return 1.0;
    uint c = 0;
    while (c < 3 && viewDepth > s.splits[c])
        c++;
    if (viewDepth > s.splits[c])
        return 1.0;
    float texel = s.texelWorld[c];
    float3 p = position + normal * (s.params.x * texel);
    float4 clip = mul(s.viewProj[c], float4(p, 1.0));
    float2 uv = float2(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    float depth = clip.z - s.params.y * texel / s.depthRange[c];
    if (any(uv < 0.0) || any(uv > 1.0) || depth > 1.0)
        return 1.0;
    Texture2D<float> map = DescriptorHandle<Texture2D<float>>(uint2(NonUniformResourceIndex(s.maps[c]), 0));
    float size = s.params.z;
    float angle = interleavedGradientNoise(pixel, frame) * 6.2831853;
    float2 rot = float2(cos(angle), sin(angle));
    float lit = 0.0;
    for (int i = 0; i < 4; i++)
    {
        float r = sqrt((float(i) + 0.5) / 4.0) * 1.5;
        float a = float(i) * 2.39996323;
        float2 o = float2(cos(a), sin(a)) * r;
        o = float2(o.x * rot.x - o.y * rot.y, o.x * rot.y + o.y * rot.x);
        lit += map.Load(int3(int2(clamp(uv * size + o, 0.0, size - 1.0)), 0)) >= depth ? 1.0 : 0.0;
    }
    return lit * 0.25;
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
