import nova.spans;

// Disjoint fields in 64-byte vertices, or raw four-byte words.
struct Params
{
    DescriptorHandle<ByteAddressBuffer> data;
    DescriptorHandle<ByteAddressBuffer> table;
    DescriptorHandle<RWByteAddressBuffer> output;
    uint base, length, first, step, spanCount, stride, fieldOffset;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(128, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.length) return;
    uint i = p.base + id.x;
    uint dest = spanIndex(p.table, p.first, p.spanCount, i, p.step);
    uint src = i * p.stride;
    uint target = dest * (p.stride == 4u ? 4u : 64u) + p.fieldOffset;
    if (p.stride == 4u) p.output.Store(target, p.data.Load(src));
    else if (p.stride == 8u) p.output.Store2(target, p.data.Load2(src));
    else if (p.stride == 12u) p.output.Store3(target, p.data.Load3(src));
    else p.output.Store4(target, p.data.Load4(src));
}
