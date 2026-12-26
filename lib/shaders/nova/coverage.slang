// One record per projection. Both visibility words identify a surface within this frame.
struct CoverageSample
{
    uint visibility; // low 27 bits: SRV, high 5: low-word width in R32_UINT (zero for RG32_UINT)
    uint count;
    float2 shiftPx;  // projection offset, +right/+down; the sample is at center - shiftPx
};

// Both IDs must fit before drawing. For the built-in visibility pass x = instance + 1, y = triangle.
uint packCoverageID(uint2 key, uint lowBits)
{
    return (key.y << lowBits) | key.x;
}

uint2 loadCoverageID(CoverageSample sample, uint2 pixel)
{
    uint lowBits = sample.visibility >> 27;
    uint slot = sample.visibility & 0x07ffffffu;
    if (lowBits != 0)
    {
        Texture2D<uint> packed = DescriptorHandle<Texture2D<uint>>(uint2(NonUniformResourceIndex(slot), 0));
        uint key = packed.Load(int3(pixel, 0));
        return uint2(key & ((1u << lowBits) - 1u), key >> lowBits);
    }
    Texture2D<uint2> wide = DescriptorHandle<Texture2D<uint2>>(uint2(NonUniformResourceIndex(slot), 0));
    return wide.Load(int3(pixel, 0));
}

struct CoverageGroup
{
    uint2 surface;
    uint mask;
    float2 shiftPx;
};

uint coverageMask(StructuredBuffer<CoverageSample> samples)
{
    return 0xffffffffu >> (32u - samples[0].count);
}

// Call while remaining != 0. The first group includes the last projection, even for 32 samples.
CoverageGroup takeCoverage(StructuredBuffer<CoverageSample> samples, uint2 pixel, inout uint remaining)
{
    CoverageGroup group;
    group.mask = 0;
    group.shiftPx = 0;
    group.surface = 0;
    for (uint bits = remaining; bits != 0; )
    {
        uint i = firstbithigh(bits);
        uint bit = 1u << i;
        bits ^= bit;
        CoverageSample s = samples[i];
        uint2 key = loadCoverageID(s, pixel);
        if (group.mask == 0) group.surface = key;
        if (all(key == group.surface))
        {
            group.mask |= bit;
            group.shiftPx += s.shiftPx;
        }
    }
    group.shiftPx /= float(countbits(group.mask));
    remaining ^= group.mask;
    return group;
}

// Extract individual samples from a chosen group without rescanning visibility. Call while group.mask != 0.
CoverageGroup takeCoverageSample(StructuredBuffer<CoverageSample> samples, inout CoverageGroup group)
{
    uint i = firstbithigh(group.mask);
    CoverageGroup one;
    one.surface = group.surface;
    one.mask = 1u << i;
    one.shiftPx = samples[i].shiftPx;
    group.mask ^= one.mask;
    return one;
}
