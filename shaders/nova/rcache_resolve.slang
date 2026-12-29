import nova.voxel_table;
// Radiance cache resolve : one thread per voxel merges the samples of the frame into the running average (the history is capped at
// `history` samples, so the cache follows changes within a few frames), clears the accumulator and evicts voxels that nothing updated for `stale` frames.
struct Params
{
    DescriptorHandle<RWStructuredBuffer<uint>> keys;
    DescriptorHandle<RWStructuredBuffer<uint>> accum;
    DescriptorHandle<RWStructuredBuffer<float4>> data;
    DescriptorHandle<RWStructuredBuffer<uint>> age;     // frame counter of the last update of a voxel
    uint capacity;
    uint frameCounter;
    float history;
    uint stale;
    uint reset;          // 1: clear everything (the scene changed)
    uint pad0;
    uint pad1;
    uint pad2;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    uint i = id.x;
    if (i >= p.capacity)
        return;
    RWStructuredBuffer<uint> keys = p.keys;
    RWStructuredBuffer<uint> accum = p.accum;
    RWStructuredBuffer<float4> data = p.data;
    RWStructuredBuffer<uint> age = p.age;
    if (p.reset != 0u)
    {
        keys[i] = 0u;
        data[i] = float4(0, 0, 0, 0);
        age[i] = p.frameCounter;
        accum[i * 4u + 0u] = 0u;
        accum[i * 4u + 1u] = 0u;
        accum[i * 4u + 2u] = 0u;
        accum[i * 4u + 3u] = 0u;
        return;
    }
    if (keys[i] == 0u || keys[i] == kVoxelExpired)
        return;
    uint count = accum[i * 4u + 3u];
    if (count > 0u)
    {
        float3 sum = float3(accum[i * 4u + 0u], accum[i * 4u + 1u], accum[i * 4u + 2u]) / 1024.0;
        accum[i * 4u + 0u] = 0u;
        accum[i * 4u + 1u] = 0u;
        accum[i * 4u + 2u] = 0u;
        accum[i * 4u + 3u] = 0u;
        float4 d = data[i];
        float n0 = min(d.w, p.history);
        float3 radiance = (d.rgb * n0 + sum) / (n0 + float(count));
        data[i] = float4(radiance, min(d.w + float(count), p.history));
        age[i] = p.frameCounter;
    }
    else if (p.frameCounter - age[i] > p.stale)
    {
        keys[i] = kVoxelExpired;
        data[i] = float4(0, 0, 0, 0);
    }
}
