// ReSTIR DI light grid: clears the cell counters, then every light adds itself to the cells its range overlaps (lists are fixed size; a full cell drops the newest lights).
import nova.restirdata;

struct Params
{
    DescriptorHandle<StructuredBuffer<RestirParams>> params;
    DescriptorHandle<StructuredBuffer<float4>> cloudPos;
    DescriptorHandle<StructuredBuffer<float4>> tris;
    DescriptorHandle<RWStructuredBuffer<uint>> cellCount;
    DescriptorHandle<RWStructuredBuffer<uint>> cellLights;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void clearGrid(uint3 id : SV_DispatchThreadID)
{
    RestirParams rp = p.params[0];
    uint cells = rp.gridDims.x * rp.gridDims.y * rp.gridDims.z;
    if (id.x < cells)
        p.cellCount[id.x] = 0;
}

[shader("compute")]
[numthreads(64, 1, 1)]
void insertLights(uint3 id : SV_DispatchThreadID)
{
    RestirParams rp = p.params[0];
    uint total = rp.cloudCount + rp.triCount;
    if (id.x >= total)
        return;
    float3 pos;
    float range;
    if (id.x < rp.cloudCount)
    {
        float4 pr = p.cloudPos[id.x];
        pos = pr.xyz;
        range = pr.w;
    }
    else
    {
        uint t = (id.x - rp.cloudCount) * 4;
        float4 a = p.tris[t], c = p.tris[t + 2], d = p.tris[t + 3];
        pos = a.xyz + (c.xyz + d.xyz) * (1.0 / 3.0);
        range = a.w + 0.5 * (length(c.xyz) + length(d.xyz));
    }
    int3 lo = rsCellOf(rp, pos - range);
    int3 hi = rsCellOf(rp, pos + range);
    hi = min(hi, lo + 3);
    lo = max(lo, 0);
    hi = min(hi, int3(rp.gridDims.xyz) - 1);
    for (int z = lo.z; z <= hi.z; z++)
        for (int y = lo.y; y <= hi.y; y++)
            for (int x = lo.x; x <= hi.x; x++)
            {
                uint cell = rsCellIndex(rp, int3(x, y, z));
                uint slot;
                InterlockedAdd(p.cellCount[cell], 1u, slot);
                if (slot < rp.gridDims.w)
                    p.cellLights[cell * rp.gridDims.w + slot] = id.x;
            }
}
