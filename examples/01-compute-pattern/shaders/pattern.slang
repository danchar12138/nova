// A compute shader that paints an animated pattern into a storage texture.
// Red grows with x and green with y, so the picture is easy to verify; blue pulses with time.
struct Params
{
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    float time;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size))
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float rings = 0.5 + 0.5 * sin(length(uv - 0.5) * 40.0 - p.time * 3.0);
    p.output[id.xy] = float4(uv.x, uv.y, 0.25 + 0.5 * rings, 1.0);
}
