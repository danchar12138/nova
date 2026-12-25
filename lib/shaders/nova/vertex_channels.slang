// Compact selected fields from the packed nova.common vertex layout. Offsets are bytes, -1 skips a field.
struct Params
{
    DescriptorHandle<ByteAddressBuffer> vertices;
    DescriptorHandle<ByteAddressBuffer> table;
    DescriptorHandle<RWByteAddressBuffer> output;
    uint base, length, first, spanCount;
    uint position, normal, uv, uv1, tangent, color;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(128, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.length) return;
    uint i = p.base + id.x;
    uint source = p.first + i;
    if (p.spanCount > 1u)
    {
        // Each pair stores a compact start and its original vertex. Never read skipped intervals.
        uint lo = 0u, hi = p.spanCount;
        while (lo + 1u < hi)
        {
            uint mid = (lo + hi) >> 1;
            if (p.table.Load(8u * mid) <= i) lo = mid;
            else hi = mid;
        }
        uint2 span = p.table.Load2(8u * lo);
        source = span.y + (i - span.x);
    }
    uint v = source * 64u;
    if (p.position != ~0u) p.output.Store3(p.position + 12u*i, p.vertices.Load3(v));
    if (p.normal != ~0u) p.output.Store3(p.normal + 12u*i, p.vertices.Load3(v+12u));
    if (p.uv != ~0u) p.output.Store2(p.uv + 8u*i, p.vertices.Load2(v+24u));
    if (p.uv1 != ~0u) p.output.Store2(p.uv1 + 8u*i, p.vertices.Load2(v+48u));
    if (p.tangent != ~0u) p.output.Store4(p.tangent + 16u*i, p.vertices.Load4(v+32u));
    if (p.color != ~0u)
    {
        uint2 c = p.vertices.Load2(v+56u);
        float4 rgba = float4(f16tof32(c.x & 0xffffu), f16tof32(c.x >> 16), f16tof32(c.y & 0xffffu), f16tof32(c.y >> 16));
        p.output.Store4(p.color + 16u*i, asuint(rgba));
    }
}
