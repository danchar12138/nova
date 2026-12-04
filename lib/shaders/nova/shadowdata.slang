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
};

float interleavedGradientNoise(float2 p, uint frame)
{
    p += 5.588238 * float(frame & 63u);
    return frac(52.9829189 * frac(dot(p, float2(0.06711056, 0.00583715))));
}

// Fraction of the sun light that reaches `position` (1 = lit). `viewDepth` is the distance along the camera's forward axis.
float sunShadow(ShadowData s, float3 position, float3 normal, float viewDepth, float2 pixel, uint frame)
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
    static const int kTaps = 12;
    for (int i = 0; i < kTaps; i++)
    {
        float r = sqrt((float(i) + 0.5) / float(kTaps)) * 1.8;
        float a = float(i) * 2.39996323;
        float2 o = float2(cos(a), sin(a)) * r;
        o = float2(o.x * rot.x - o.y * rot.y, o.x * rot.y + o.y * rot.x);
        int2 tc = int2(clamp(uv * size + o, 0.0, size - 1.0));
        lit += map.Load(int3(tc, 0)) >= depth ? 1.0 : 0.0;
    }
    return lit / float(kTaps);
}
