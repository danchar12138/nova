// Film grain: multiplicative noise in log2 (stops) whose strength follows the luminance (strongest in the mid tones, weaker in deep
// shadows and in highlights, like silver halide film). The noise is a smooth value noise on a lattice of `grainSize` pixels,
// normalized to unit variance, reseeded every frame from `seed` (the frame number), so the pattern is deterministic.
import nova.post_common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    float intensity;   // standard deviation of the noise in stops at mid grey
    float grainSize;   // pixels
    float chroma;      // 0 = monochrome grain, 1 = independent per channel
    uint seed;
};
ConstantBuffer<Params> p : register(b0);

// Approximately Gaussian (Irwin-Hall of 4 uniforms, unit variance) lattice value.
float lattice(int2 cell, uint channel)
{
    uint seed = p.seed * 3u + channel * 7919u;
    float s = 0.0;
    for (uint i = 0; i < 4; i++)
        s += postHash(uint2(cell + 100000), seed + i * 104729u);
    return (s - 2.0) * 1.7320508;   // variance of the sum of 4 uniforms = 1/3
}

float grain(float2 pixel, uint channel)
{
    float2 q = pixel / p.grainSize;
    int2 c0 = int2(floor(q));
    float2 f = q - float2(c0);
    float2 w = f * f * (3.0 - 2.0 * f);
    float4 weights = float4((1.0 - w.x) * (1.0 - w.y), w.x * (1.0 - w.y), (1.0 - w.x) * w.y, w.x * w.y);
    float v = lattice(c0, channel) * weights.x + lattice(c0 + int2(1, 0), channel) * weights.y
            + lattice(c0 + int2(0, 1), channel) * weights.z + lattice(c0 + int2(1, 1), channel) * weights.w;
    return v / sqrt(dot(weights, weights));
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> input = p.input;
    float4 c = input.Load(int3(id.xy, 0));
    float2 pixel = float2(id.xy) + 0.5;
    float mono = grain(pixel, 0);
    float3 n = lerp(float3(mono, mono, mono), float3(mono, grain(pixel, 1), grain(pixel, 2)), p.chroma);
    float l = postLuma(max(c.rgb, 0.0));
    float t = l / (l + 0.18);                       // 0.5 at mid grey
    float response = lerp(0.35, 1.0, 4.0 * t * (1.0 - t));
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(c.rgb * exp2(n * (p.intensity * response)), c.a);
}
