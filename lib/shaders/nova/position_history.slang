// Convert a range of packed object-space positions to the float4 history shared with GPU skinning.
struct Params
{
    DescriptorHandle<ByteAddressBuffer> vertices;
    DescriptorHandle<RWByteAddressBuffer> history;
    uint first;
    uint count;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(128, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count) return;
    uint i = p.first + id.x;
    p.history.Store4(i * 16u, uint4(p.vertices.Load3(i * 64u), 0u));
}
