import nova.spans;

// Convert a range of packed object-space positions to float4 motion history.
struct Params
{
    DescriptorHandle<ByteAddressBuffer> vertices;
    DescriptorHandle<RWByteAddressBuffer> history;
    DescriptorHandle<ByteAddressBuffer> table;
    uint base, length, first, step, spanCount;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(128, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.length) return;
    uint i = spanIndex(p.table, p.first, p.spanCount, p.base + id.x, p.step);
    p.history.Store4(i * 16u, uint4(p.vertices.Load3(i * 64u), 0u));
}
