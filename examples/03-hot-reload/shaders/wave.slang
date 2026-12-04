// Edit this file while the example runs: the shader recompiles and the picture changes within a second.
// A compile error keeps the previous shader on screen and is reported in the log with file and line.
static const float kFrequency = 20.0;

struct Params
{
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    float time;
    float3 tint;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size))
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float wave = 0.5 + 0.5 * sin(uv.x * kFrequency + p.time * 2.0);
    p.output[id.xy] = float4(p.tint * wave, 1.0);
}
