// A user-written post pass: vignette, a slow colour fringe and film grain on the renderer's finished (display encoded) image.
struct Params
{
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    float time;
    float strength;
};
ConstantBuffer<Params> p : register(b0);

float hash(uint2 v)
{
    uint n = v.x * 1973u + v.y * 9277u + 26699u;
    n = (n << 13u) ^ n;
    return float((n * (n * n * 15731u + 789221u) + 1376312589u) & 0x7fffffffu) / 2147483648.0;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size))
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float2 centered = uv - 0.5;
    float r2 = dot(centered, centered);
    // Colour fringe grows toward the edges.
    int2 shift = int2(centered * 12.0 * p.strength * (0.6 + 0.4 * sin(p.time)));
    int2 hi = int2(p.size) - 1;
    float red = p.input[clamp(int2(id.xy) + shift, int2(0, 0), hi)].r;
    float green = p.input[id.xy].g;
    float blue = p.input[clamp(int2(id.xy) - shift, int2(0, 0), hi)].b;
    float3 color = float3(red, green, blue);
    color *= 1.0 - smoothstep(0.1, 0.55, r2) * 0.75 * p.strength;
    color += (hash(id.xy + uint2(uint(p.time * 24.0), 0u)) - 0.5) * 0.04 * p.strength;
    p.output[id.xy] = float4(saturate(color), 1.0);
}
