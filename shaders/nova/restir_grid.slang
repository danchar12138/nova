// ReSTIR DI light grid: clears the cell counters, then every light adds itself to the cells its range overlaps (overflow selects the complete domain).
import nova.restirdata;

struct Params
{
    DescriptorHandle<StructuredBuffer<RestirParams>> params;
    DescriptorHandle<StructuredBuffer<float4>> cloudPos;
    DescriptorHandle<StructuredBuffer<float4>> tris;
    DescriptorHandle<RWStructuredBuffer<uint>> cellCount;
    DescriptorHandle<RWStructuredBuffer<uint>> cellLights;
    uint row;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void clearGrid(uint3 id : SV_DispatchThreadID)
{
    RestirParams rp = p.params[0];
    uint cells = rp.gridDims.x * rp.gridDims.y * rp.gridDims.z;
    if (id.x <= cells)
        p.cellCount[id.x] = 0;
}

[shader("compute")]
[numthreads(64, 1, 1)]
void insertLights(uint3 id : SV_DispatchThreadID)
{
    RestirParams rp = p.params[0];
    uint total = rp.cloudCount + rp.triCount;
    uint light = id.x + id.y * p.row;
    if (light >= total)
        return;
    float3 lower, upper, center = 0;
    float radius = 0;
    bool unlimited;
    float3 facing = 0;
    if (light < rp.cloudCount)
    {
        float4 pr = p.cloudPos[light];
        center = pr.xyz; radius = pr.w; unlimited = pr.w <= 0;
        lower = pr.xyz - pr.w;
        upper = pr.xyz + pr.w;
    }
    else
    {
        uint t = (light - rp.cloudCount) * 4;
        float4 a = p.tris[t];
        float3 b = a.xyz + p.tris[t + 2].xyz, c = a.xyz + p.tris[t + 3].xyz;
        center = a.xyz; unlimited = a.w <= 0;
        facing = cross(p.tris[t + 2].xyz, p.tris[t + 3].xyz) * p.tris[t + 1].w;
        lower = min(a.xyz, min(b, c)) - a.w;
        upper = max(a.xyz, max(b, c)) + a.w;
    }
    // rangeWindow treats nonpositive ranges as unbounded. Store once for all cells.
    if (unlimited)
    {
        uint sharedCell = rp.gridDims.x * rp.gridDims.y * rp.gridDims.z;
        uint slot;
        InterlockedAdd(p.cellCount[sharedCell], 1u, slot);
        if (slot < rp.gridDims.w) p.cellLights[sharedCell * rp.gridDims.w + slot] = light;
        return;
    }
    // Clip against the grid itself. A fixed span starting at the negative corner
    // discarded the positive side of broad emitters, even inside their range.
    int3 lo = rsCellOf(rp, lower);
    int3 hi = rsCellOf(rp, upper);
    lo = max(lo, 0);
    hi = min(hi, int3(rp.gridDims.xyz) - 1);
    for (int z = lo.z; z <= hi.z; z++)
        for (int y = lo.y; y <= hi.y; y++)
            for (int x = lo.x; x <= hi.x; x++)
            {
                float3 corner = rp.gridOrigin.xyz + float3(x,y,z) * rp.gridOrigin.w;
                if (radius > 0.0)
                {
                    float3 gap = center - clamp(center, corner, corner + rp.gridOrigin.w);
                    if (dot(gap, gap) > radius * radius) continue;
                }
                else if (any(facing != 0))
                {
                    // Keep straddling cells. A box wholly behind a one-sided emitter
                    // must not spend a grid slot that could hold a contributing light.
                    float3 farthest = corner + select(facing > 0, rp.gridOrigin.www, float3(0));
                    if (dot(facing, farthest - center) < 0) continue;
                }
                uint cell = rsCellIndex(rp, int3(x, y, z));
                uint slot;
                InterlockedAdd(p.cellCount[cell], 1u, slot);
                if (slot < rp.gridDims.w)
                    p.cellLights[cell * rp.gridDims.w + slot] = light;
            }
}
