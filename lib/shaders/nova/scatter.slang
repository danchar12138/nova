import nova.spans;

// Disjoint CPU patches in packed vertex (64 bytes) or raw word (4 bytes) units.
struct Params
{
    DescriptorHandle<ByteAddressBuffer> data;
    DescriptorHandle<ByteAddressBuffer> table;
    DescriptorHandle<RWByteAddressBuffer> output;
    uint base, length, spanCount, stride;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(128, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.length) return;
    uint i = p.base + id.x;
    uint dest = spanIndex(p.table, 0u, p.spanCount, i);
    if (p.stride == 4u) p.output.Store(dest * 4u, p.data.Load(i * 4u));
    else
    {
        [unroll] for (uint j = 0u; j < 64u; j += 16u)
            p.output.Store4(dest * 64u + j, p.data.Load4(i * 64u + j));
    }
}
