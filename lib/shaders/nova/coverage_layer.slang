// Restore opaque color before sky and forward draws for this projection.
struct Params
{
    DescriptorHandle<Texture2DArray<float4>> layers;
    DescriptorHandle<RWTexture2D<float4>> hdr;
    uint2 size;
    uint layer;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    p.hdr[id.xy] = p.layers.Load(int4(id.xy, p.layer, 0));
}
