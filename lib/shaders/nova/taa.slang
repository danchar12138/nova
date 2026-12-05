// Temporal anti-aliasing: reprojects the previous output with the motion vectors, clips it to the color range of the current
// frame's 3x3 neighbourhood (variance clipping in YCoCg) and blends. Operates on exposed linear HDR; colors are compressed
// by 1 / (1 + luma) while blending so bright pixels do not cause fireflies.
struct Params
{
    DescriptorHandle<Texture2D<float4>> current;
    DescriptorHandle<Texture2D<float4>> history;
    DescriptorHandle<Texture2D<float2>> motion;    // uv-space motion: where this pixel was in the previous frame = uv + motion
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> linearClamp;
    uint2 size;
    float blend;     // weight of the current frame at rest, about 0.1
    uint reset;      // 1: no valid history
};
ConstantBuffer<Params> p : register(b0);

float luma(float3 c) { return dot(c, float3(0.2126, 0.7152, 0.0722)); }
float3 compress(float3 c) { return c / (1.0 + luma(c)); }
float3 decompress(float3 c) { return c / max(1.0 - luma(c), 1e-3); }
float3 toYCoCg(float3 c) { return float3(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b); }
float3 fromYCoCg(float3 c) { return float3(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z); }

// Catmull-Rom filtered history (5 bilinear taps, Jimenez 2016).
float3 sampleHistory(float2 uv)
{
    float2 pos = uv * float2(p.size);
    float2 center = floor(pos - 0.5) + 0.5;
    float2 f = pos - center;
    float2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    float2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    float2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    float2 w3 = f * f * (-0.5 + 0.5 * f);
    float2 w12 = w1 + w2;
    float2 tc12 = (center + w2 / w12) / float2(p.size);
    float2 tc0 = (center - 1.0) / float2(p.size);
    float2 tc3 = (center + 2.0) / float2(p.size);
    Texture2D<float4> h = p.history;
    SamplerState s = p.linearClamp;
    float3 r = h.SampleLevel(s, float2(tc12.x, tc0.y), 0).rgb * (w12.x * w0.y)
             + h.SampleLevel(s, float2(tc0.x, tc12.y), 0).rgb * (w0.x * w12.y)
             + h.SampleLevel(s, float2(tc12.x, tc12.y), 0).rgb * (w12.x * w12.y)
             + h.SampleLevel(s, float2(tc3.x, tc12.y), 0).rgb * (w3.x * w12.y)
             + h.SampleLevel(s, float2(tc12.x, tc3.y), 0).rgb * (w12.x * w3.y);
    return max(r, 0.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> cur = p.current;
    int2 ip = int2(id.xy);
    float3 c = cur.Load(int3(ip, 0)).rgb;
    if (p.reset != 0)
    {
        p.output[id.xy] = float4(c, 1.0);
        return;
    }
    // Neighbourhood statistics.
    float3 m1 = float3(0, 0, 0), m2 = float3(0, 0, 0);
    float3 centerY = toYCoCg(compress(c));
    for (int y = -1; y <= 1; y++)
    {
        for (int x = -1; x <= 1; x++)
        {
            int2 q = clamp(ip + int2(x, y), int2(0, 0), int2(p.size) - 1);
            float3 s = toYCoCg(compress(cur.Load(int3(q, 0)).rgb));
            m1 += s;
            m2 += s * s;
        }
    }
    float3 mean = m1 / 9.0;
    float3 sigma = sqrt(max(m2 / 9.0 - mean * mean, 0.0));
    float3 lo = mean - 1.25 * sigma, hi = mean + 1.25 * sigma;

    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float2 mv = p.motion.Load(int3(ip, 0));
    float2 huv = uv + mv;
    float3 result = c;
    if (all(huv > 0.0) && all(huv < 1.0))
    {
        float3 h = toYCoCg(compress(sampleHistory(huv)));
        // Clip toward the neighbourhood mean (keeps hue better than a per-channel clamp).
        float3 dir = h - mean;
        float3 inv = 1.0 / max(abs(dir) / max(hi - mean, 1e-5), 1e-5);
        float t = saturate(min(inv.x, min(inv.y, inv.z)));
        float3 clipped = mean + dir * t;
        float speed = length(mv * float2(p.size));
        float alpha = saturate(p.blend + speed * 0.05);
        alpha = lerp(alpha, max(alpha, 0.5), 1.0 - t);   // history was far outside: trust the current frame
        result = decompress(fromYCoCg(lerp(clipped, centerY, alpha)));
    }
    p.output[id.xy] = float4(result, 1.0);
}
