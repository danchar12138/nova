// Depth after the forward pass can differ from the opaque visibility winner.
struct Params
{
    DescriptorHandle<Texture2D<float4>> depth;
    DescriptorHandle<RWByteAddressBuffer> result;
    uint2 pixel;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    p.result.Store(0, asuint(p.depth.Load(int3(p.pixel, 0)).r));
}
