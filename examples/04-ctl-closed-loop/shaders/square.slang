// Draws a dark checkered background and an orange square centred on `pos` (pixels).
struct Params
{
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    float2 pos;
    float half;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size))
        return;
    uint2 cell = id.xy / 40;
    float shade = ((cell.x + cell.y) & 1) == 0 ? 0.10 : 0.14;
    float3 color = float3(shade, shade, shade + 0.03);
    float2 d = abs(float2(id.xy) + 0.5 - p.pos);
    if (d.x <= p.half && d.y <= p.half)
        color = float3(1.0, 0.55, 0.1);
    p.output[id.xy] = float4(color, 1.0);
}
