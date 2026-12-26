// Map a compact item index back to its original stream. Single runs need no table.
uint spanIndex(DescriptorHandle<ByteAddressBuffer> table, uint first, uint count, uint i, uint step = 1u)
{
    if (count <= 1u) return first + i * step;
    uint lo = 0u, hi = count;
    while (lo + 1u < hi)
    {
        uint mid = (lo + hi) >> 1;
        if (table.Load(8u * mid) <= i) lo = mid;
        else hi = mid;
    }
    uint2 span = table.Load2(8u * lo);
    return span.y + (i - span.x);
}
