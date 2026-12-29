import nova.voxel_table;
// Caustic map resolve : one thread per voxel merges the irradiance the photons of this frame brought into the running average
// (the history is capped at `history` frames, so the map follows moving lights and casters within that many frames), clears the accumulator and evicts
// voxels that no photon reached for `stale` frames. A frame without photons is a sample of zero: the average fades out by itself. The result goes into one
// record per voxel (irradiance and key together: a lookup is one fetch) and the blocks around every live voxel are stamped in the block mask, which lets a
// lookup far from any caustic return without reading the voxel table.
import nova.caustic;

struct Params
{
    DescriptorHandle<RWStructuredBuffer<uint>> keys;
    DescriptorHandle<RWStructuredBuffer<uint>> accum;
    DescriptorHandle<RWStructuredBuffer<uint4>> data;
    DescriptorHandle<RWStructuredBuffer<uint2>> age;    // x: frame counter of the last frame a photon landed in a voxel, y: frames behind the average
    DescriptorHandle<RWStructuredBuffer<uint>> mask;
    uint capacity;
    uint maskSize;
    uint frameCounter;
    float history;
    uint stale;
    uint reset;          // 1: clear everything (the scene changed)
    uint pad0;
    uint pad1;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    uint i = id.x + (id.y << 16u); // dispatchSize in caustics.ts
    if (i >= p.capacity)
        return;
    RWStructuredBuffer<uint> keys = p.keys;
    RWStructuredBuffer<uint> accum = p.accum;
    RWStructuredBuffer<uint4> data = p.data;
    RWStructuredBuffer<uint2> age = p.age;
    RWStructuredBuffer<uint> mask = p.mask;
    if (p.reset != 0u)
    {
        if (i == 0u)
        {
            accum[p.capacity * 8u] = 0u;
            accum[p.capacity * 8u + 1u] = 0u;
        }
        keys[i] = 0u;
        data[i] = uint4(0, 0, 0, 0);
        age[i] = uint2(p.frameCounter, 0u);
        for (uint k = 0; k < 8u; k++)
            accum[i * 8u + k] = 0u;
        for (uint slot = i; slot < p.maskSize; slot += p.capacity)
            mask[slot] = 0u;
        return;
    }
    if (i == 0u)
    {
        mask[0] = p.frameCounter + 1u;     // the stamp of this frame; the entries written below equal it
        accum[p.capacity * 8u + 1u] = accum[p.capacity * 8u];   // photons lost to a full table this frame, for the CPU to read
        accum[p.capacity * 8u] = 0u;
    }
    //     // the stamp of this frame; the entries written below equal it
    uint key = keys[i];
    if (key == 0u || key == kVoxelExpired)
        return;
    uint count = accum[i * 8u + 3u];
    float3 frame = float3(accum[i * 8u + 0u], accum[i * 8u + 1u], accum[i * 8u + 2u]) / kCausticFixed;
    accum[i * 8u + 0u] = 0u;
    accum[i * 8u + 1u] = 0u;
    accum[i * 8u + 2u] = 0u;
    accum[i * 8u + 3u] = 0u;
    uint2 a = age[i];
    float3 old = asfloat(data[i].xyz);
    float n = min((float)a.y + 1.0, p.history);
    float3 e = lerp(old, frame, 1.0 / n);
    uint last = a.x;
    if (count > 0u)
        last = p.frameCounter;
    else if (p.frameCounter - last > p.stale)
    {
        keys[i] = kVoxelExpired;
        data[i] = uint4(0, 0, 0, kVoxelExpired);
        age[i] = uint2(last, 0u);
        return;
    }
    age[i] = uint2(last, (uint)min(n, 65535.0));
    data[i] = uint4(asuint(e), key);
    // Stamp the blocks within two voxels of this one (a lookup tests the block of its own voxel, the four voxels it blends are at most two voxels away).
    int3 c = int3(asint(accum[i * 8u + 4u]), asint(accum[i * 8u + 5u]), asint(accum[i * 8u + 6u]));
    uint lb = accum[i * 8u + 7u];
    int3 lo = (c - 2) >> 3, hi = (c + 2) >> 3;
    uint stamp = p.frameCounter + 1u;
    for (int z = lo.z; z <= hi.z; z++)
        for (int y = lo.y; y <= hi.y; y++)
            for (int x = lo.x; x <= hi.x; x++)
                mask[CausticView.maskEntry(int3(x, y, z), lb >> 3, lb & 7u, p.maskSize)] = stamp;
}
