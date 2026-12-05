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

uint3 pcg3d(uint3 v)
{
    v = v * 1664525u + 1013904223u;
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    v ^= v >> 16u;
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    return v;
}

// Approximately Gaussian with unit variance: the sum of the four bytes of a hash word (Irwin-Hall, mean 510, standard deviation 147.8).
float gaussianOf(uint h)
{
    return (float((h & 255u) + ((h >> 8u) & 255u) + ((h >> 16u) & 255u) + (h >> 24u)) - 510.0) * (1.0 / 147.8);
}

// One lattice node: three independent values (one per color channel) from a single hash.
float3 lattice(int2 cell, uint seed)
{
    uint3 h = pcg3d(uint3(uint(cell.x + 100000), uint(cell.y + 100000), seed));
    return float3(gaussianOf(h.x), gaussianOf(h.y), gaussianOf(h.z));
}

float3 grain(float2 pixel)
{
    float2 q = pixel / p.grainSize;
    int2 c0 = int2(floor(q));
    float2 f = q - float2(c0);
    float2 w = f * f * (3.0 - 2.0 * f);
    float4 weights = float4((1.0 - w.x) * (1.0 - w.y), w.x * (1.0 - w.y), (1.0 - w.x) * w.y, w.x * w.y);
    float3 v = lattice(c0, p.seed) * weights.x + lattice(c0 + int2(1, 0), p.seed) * weights.y
             + lattice(c0 + int2(0, 1), p.seed) * weights.z + lattice(c0 + int2(1, 1), p.seed) * weights.w;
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
    float3 independent = grain(pixel);
    float3 n = lerp(independent.xxx, independent, p.chroma);
    float l = postLuma(max(c.rgb, 0.0));
    float t = l / (l + 0.18);                       // 0.5 at mid grey
    float response = lerp(0.35, 1.0, 4.0 * t * (1.0 - t));
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(c.rgb * exp2(n * (p.intensity * response)), c.a);
}
