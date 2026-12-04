// Fills a tiny texture with a constant color so the acceptance suite can read the result back and compare it.
static const float3 kColor = float3(0.2, 0.4, 0.6);

struct Params
{
    DescriptorHandle<RWTexture2D<float4>> output;
    float scale;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(4, 4, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    p.output[id.xy] = float4(kColor * p.scale, 1.0);
}
