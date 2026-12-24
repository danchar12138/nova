// Converts the premultiplied UI target into the straight-alpha layer the compositor expects (lib/nova/ui.ts).
import nova.common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    uint linearLight;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    float4 c = p.source[id.xy];
    float3 straight = c.a > 0.0 ? saturate(c.rgb / c.a) : float3(0, 0, 0);
    p.output[id.xy] = float4(p.linearLight != 0 ? linearToSrgb(straight) : straight, c.a);
}
