import nova.coverage;
struct Params
{
    DescriptorHandle<StructuredBuffer<CoverageSample>> table;
    DescriptorHandle<RWByteAddressBuffer> output;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1,1,1)]
void main(uint3 id : SV_DispatchThreadID)
{
    StructuredBuffer<CoverageSample> samples = p.table;
    uint remaining = coverageMask(samples);
    uint n = 0;
    while (remaining != 0)
    {
        CoverageGroup g = takeCoverage(samples, id.xy, remaining);
        if (n == 0)
        {
            p.output.Store3(24 * id.x, uint3(g.surface, g.mask));
            p.output.Store2(24 * id.x + 12, asuint(g.shiftPx));
        }
        n++;
    }
    p.output.Store(24 * id.x + 20, n);
}
