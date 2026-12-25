// Temporal anti-aliasing and upsampling in exposed linear HDR. Gather current samples at their actual
// projection offsets. Reproject the previous display image and clip it against local YCoCg statistics.
struct Params
{
    DescriptorHandle<Texture2D<float4>> current;
    DescriptorHandle<Texture2D<float4>> history;
    DescriptorHandle<Texture2D<float>> depth;
    DescriptorHandle<Texture2D<float2>> motion;    // uv-space motion: where this pixel was in the previous frame = uv + motion
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> linearClamp;
    uint2 size;      // output (display) size
    uint2 renderSize;
    float2 jitter;   // this frame's projection jitter in render pixels: render pixel r sampled the scene at r + 0.5 - jitter
    float blend;     // weight of the current frame at rest, about 0.1
    uint integrated; // current pixels already integrate spatial samples
    uint reset;      // 1: no valid history
};
ConstantBuffer<Params> p : register(b0);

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
    // The five-tap approximation omits four corners. Preserve unit gain during fractional motion.
    float omitted = (w0.x + w3.x) * (w0.y + w3.y);
    return max(r / (1.0 - omitted), 0.0);
}

// Keep only one-pixel depth runs. Radius 2 already belongs to the local neighbourhood,
// radius 9 closes the last candidate. A solid silhouette or a screen edge has no closing gap.
float3 thinContrast(int2 base, int2 step, float foreground, float3 mean, float3 direction)
{
    uint mask = 0;
    for (int j = 0; j < 7; ++j)
    {
        int2 r = clamp(base + (j+3)*step, int2(0,0), int2(p.renderSize)-1);
        if (p.depth.Load(int3(r,0)) > foreground) mask |= 1u << j;
    }
    uint isolated = mask & ~((mask << 1) | (mask >> 1)) & 63u;
    if (isolated == 0) return 0;
    int2 r = base + (int(firstbitlow(isolated))+3)*step;
    return (toYCoCg(p.current.Load(int3(r,0)).rgb) - mean) * direction;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> cur = p.current;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float2 q = uv * float2(p.renderSize);          // output pixel center in render pixels
    int2 base = clamp(int2(floor(q + p.jitter)), int2(0, 0), int2(p.renderSize) - 1);
    // An integrated input already contains an area estimate. Do not filter it twice.
    float3 current = 0;
    if (p.integrated != 0)
    {
        current = all(p.size == p.renderSize) ? cur.Load(int3(base, 0)).rgb : cur.SampleLevel(p.linearClamp, uv, 0).rgb;
        if (p.reset != 0 || p.blend == 1.0)
        {
            p.output[id.xy] = float4(clamp(current, 0.0, 65504.0), 1.0);
            return;
        }
    }
    // Reversed Z. Preserve the center on ties. Thin foreground edges can fall between motion samples.
    int2 motionPixel = base;
    float centerDepth = p.depth.Load(int3(base, 0));
    float closest = centerDepth;
    // Neighbourhood statistics and the jitter-aware weighted current color.
    float3 m1 = float3(0, 0, 0), m2 = float3(0, 0, 0);
    float3 acc = float3(0, 0, 0);
    float wsum = 0.0;
    for (int y = -1; y <= 1; y++)
    {
        for (int x = -1; x <= 1; x++)
        {
            int2 r = clamp(base + int2(x, y), int2(0, 0), int2(p.renderSize) - 1);
            float depth = p.depth.Load(int3(r, 0));
            if (depth > closest) { closest = depth; motionPixel = r; }
            float3 c = cur.Load(int3(r, 0)).rgb;
            float3 s = toYCoCg(c);
            m1 += s;
            m2 += s * s;
            if (p.integrated == 0)
            {
                float2 d = (float2(r) + 0.5 - p.jitter) - q;
                float w = exp(-2.3 * dot(d, d));
                acc += c * w;
                wsum += w;
            }
        }
    }
    if (p.integrated == 0) current = acc / max(wsum, 1e-4);
    float3 centerY = toYCoCg(current);
    if (p.reset != 0)
    {
        p.output[id.xy] = float4(clamp(current, 0.0, 65504.0), 1.0);
        return;
    }
    float3 mean = m1 / 9.0;
    float3 variance = max(m2 / 9.0 - mean * mean, 0.0);
    if (p.integrated == 0)
    {
        // A jittered 3x3 neighbourhood can miss a whole subpixel line. Widen the clipping range
        // with four axial samples, but never feed those samples into the current color or its mean.
        const int2 axial[4] = { int2(2, 0), int2(-2, 0), int2(0, 2), int2(0, -2) };
        for (int i = 0; i < 4; ++i)
        {
            int2 r = clamp(base + axial[i], int2(0, 0), int2(p.renderSize) - 1);
            float depth = p.depth.Load(int3(r, 0));
            if (depth > closest) { closest = depth; motionPixel = r; }
            float3 s = toYCoCg(cur.Load(int3(r, 0)).rgb);
            m1 += s;
            m2 += s * s;
        }
        float3 outer = m1 / 13.0;
        variance = max(variance, m2 / 13.0 - outer * outer);
    }
    float3 extent = 1.5 * sqrt(variance);

    float2 mv = p.motion.Load(int3(motionPixel, 0));
    float2 huv = uv + mv;
    float3 result = centerY;
    if (all(huv > 0.0) && all(huv < 1.0))
    {
        float3 h = toYCoCg(sampleHistory(huv));
        // A jittered frame may miss an entire run of subpixel features. Opposing isolated
        // foreground samples can bound history, never supply the current color or motion.
        if (p.integrated == 0 && p.blend < 1.0 && any(abs(h - mean) > extent))
        {
            // Extrapolate the local reversed-depth slope from radius 2 to radius 8.
            float foreground = centerDepth + 4.0 * (closest - centerDepth);
            float3 direction = sign(h - mean);
            for (int i = 0; i < 2; ++i)
            {
                int2 axis = i == 0 ? int2(1,0) : int2(0,1);
                float3 a = thinContrast(base, axis, foreground, mean, direction);
                float3 b = thinContrast(base, -axis, foreground, mean, direction);
                extent = max(extent, 0.5 * min(a,b));
            }
        }
        // Clip toward the neighbourhood mean (keeps hue better than a per-channel clamp).
        float3 dir = h - mean;
        // Unsupported channels with zero extent clip exactly to the mean.
        float3 inv = select(abs(dir) > extent, extent / max(abs(dir), 1e-20), 1.0);
        float t = saturate(min(inv.x, min(inv.y, inv.z)));
        float3 clipped = mean + dir * t;
        float speed = length(mv * float2(p.size));
        float alpha = saturate(p.blend + speed * 0.05);
        alpha = lerp(alpha, max(alpha, 0.5), 1.0 - t);   // history was far outside: trust the current frame
        result = lerp(clipped, centerY, alpha);
    }
    p.output[id.xy] = float4(clamp(fromYCoCg(result), 0.0, 65504.0), 1.0);
}
