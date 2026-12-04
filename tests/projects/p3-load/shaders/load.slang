// A deliberately heavy compute pass (a few hundred sin/cos per pixel) so GPU pass times are well above timer noise.
struct Params
{
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    float time;
    uint iterations;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size))
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float acc = 0.0;
    for (uint i = 0; i < p.iterations; i++)
        acc += sin(uv.x * (float)i + p.time) * cos(uv.y * (float)i - p.time);
    float v = 0.5 + 0.5 * sin(acc * 0.01);
    p.output[id.xy] = float4(v, uv.x * 0.5, uv.y * 0.5, 1.0);
}
