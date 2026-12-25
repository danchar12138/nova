// One record per projection. Both visibility words identify a surface within this frame.
struct CoverageSample
{
    uint visibility; // rg32uint SRV
    uint count;
    float2 shiftPx;  // projection offset, +right/+down; the sample is at center - shiftPx
};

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
        Texture2D<uint2> visibility = DescriptorHandle<Texture2D<uint2>>(uint2(NonUniformResourceIndex(s.visibility), 0));
        uint2 key = visibility.Load(int3(pixel, 0));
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
