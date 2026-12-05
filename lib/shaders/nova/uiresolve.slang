// Converts the premultiplied UI target into the straight-alpha layer the compositor expects (lib/nova/ui.ts).
struct Params
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    float4 c = p.source[id.xy];
    p.output[id.xy] = c.a > 0.0 ? float4(saturate(c.rgb / c.a), c.a) : float4(0, 0, 0, 0);
}
