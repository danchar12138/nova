// Convert a range of packed object-space positions to float4 motion history or tightly packed XYZ for readback.
struct Params
{
    DescriptorHandle<ByteAddressBuffer> vertices;
    DescriptorHandle<RWByteAddressBuffer> history;
    uint first;
    uint count;
    uint stride;
    uint outputFirst;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(128, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count) return;
    uint i = p.outputFirst + id.x;
    uint3 xyz = p.vertices.Load3((p.first + id.x) * 64u);
    if (p.stride == 12u) p.history.Store3(i * 12u, xyz);
    else p.history.Store4(i * 16u, uint4(xyz, 0u));
}
