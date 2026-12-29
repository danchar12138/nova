// nova/rcache: a world-space hashed radiance cache . The cache stores, per voxel, the radiance that arrives at a
// surface from the hemisphere above it (cosine weighted, the "E / pi" a Lambertian surface multiplies with its albedo). Voxels are keyed by their
// position quantised with a cell size that grows with the distance from the camera, and by the dominant axis of the surface normal (six buckets, so the
// two faces of a thin wall never share a voxel). The path tracer ends a path in the cache instead of cutting it off (nova/ptcore, `IRcQuery`); the
// update pass (rcache_update.slang) writes samples, the resolve pass (rcache_resolve.slang) merges them with the history and evicts stale voxels.
import nova.common;
import nova.voxel_table;

static const float kRcFixed = 1024.0;     // fixed point scale of the accumulated radiance (atomic uint adds)
static const uint kRcNone = 0xffffffffu;

uint rcMix(uint x)
{
    x ^= x >> 16;
    x *= 0x7feb352du;
    x ^= x >> 15;
    x *= 0x846ca68bu;
    x ^= x >> 16;
    return x;
}

/// What the path tracer asks of a cache: the radiance arriving at a surface point (rgb, cosine weighted average), or false when nothing is known there.
interface IRcQuery
{
    bool lookup(FrameData f, float3 position, float3 geometricNormal, out float3 radiance);
}

/// The reference path tracer has no cache: it runs more bounces instead.
struct NoCache : IRcQuery
{
    bool lookup(FrameData f, float3 position, float3 geometricNormal, out float3 radiance)
    {
        radiance = float3(0, 0, 0);
        return false;
    }
}

/// The cache of a pass: three buffers and the quantisation rules.
struct RcView : IRcQuery
{
    DescriptorHandle<RWStructuredBuffer<uint>> keys;       // capacity hash keys, 0 = free
    DescriptorHandle<RWStructuredBuffer<uint>> accum;      // 4 uints per voxel: fixed point r, g, b of this frame's samples, sample count
    DescriptorHandle<RWStructuredBuffer<float4>> data;     // resolved radiance (rgb) and the number of samples behind it (w)
    uint capacity;                                         // a power of two; 0 = cache off
    float cellSize;                                        // meters of the finest cell
    float lodDistance;                                     // meters from the camera up to which the finest cell is used; beyond, a cell doubles with the distance
    uint pad;

    /// Hash index and check key of the voxel of a surface point.
    void voxel(FrameData f, float3 position, float3 geometricNormal, out uint index, out uint key)
    {
        float dist = length(position - f.cameraPosition.xyz);
        uint level = dist < lodDistance ? 0u : 1u + (uint)floor(log2(dist / lodDistance));
        float cell = cellSize * exp2((float)level);
        float3 a = abs(geometricNormal);
        uint bucket = (a.x >= a.y && a.x >= a.z) ? (geometricNormal.x < 0.0 ? 1u : 0u) : (a.y >= a.z) ? (geometricNormal.y < 0.0 ? 3u : 2u) : (geometricNormal.z < 0.0 ? 5u : 4u);
        // Pushed half a cell along the normal so that a surface lying on a cell boundary does not flicker between two voxels.
        int3 c = (int3)floor((position + geometricNormal * (0.5 * cell)) / cell);
        // Quantize the tangent plane relative to this cell, not world zero. Sliding along a
        // sloped plane keeps the same layer, while nearby parallel sheets can store separate light.
        // Coarser levels keep the shared estimate: splitting distant samples destabilizes thin edges.
        float3 local = (position - float3(c) * cell) / cell;
        int layer = level == 0u ? int(floor(dot(local, geometricNormal) * 8.0 + 0.5)) : 0;
        uint h = rcMix(asuint(layer) * 0x85ebca6bu ^ asuint(c.x) ^ rcMix(asuint(c.y) ^ rcMix(asuint(c.z) ^ rcMix(level * 8u + bucket + 0x9e3779b9u))));
        index = h & (capacity - 1u);
        key = rcMix(h ^ 0xb5297a4du) | 1u;
    }

    /// The slot of a voxel, or kRcNone.
    uint find(uint index, uint key)
    {
        RWStructuredBuffer<uint> k = keys;
        for (uint i = 0; i < kVoxelProbes; i++)
        {
            uint slot = (index + i) & (capacity - 1u);
            uint v = k[slot];
            if (v == key)
                return slot;
            if (v == 0u)
                return kRcNone;
        }
        return kRcNone;
    }

    /// The slot of a voxel, claiming a free one when it does not exist yet; kRcNone when the probe window is full.
    uint insert(uint index, uint key)
    {
        return insertVoxel(keys, capacity, index, key);
    }

    /// Adds one radiance sample to a voxel's accumulator of this frame.
    void add(uint slot, float3 radiance)
    {
        RWStructuredBuffer<uint> a = accum;
        uint3 q = (uint3)(radiance * kRcFixed + 0.5);
        InterlockedAdd(a[slot * 4u + 0u], q.x);
        InterlockedAdd(a[slot * 4u + 1u], q.y);
        InterlockedAdd(a[slot * 4u + 2u], q.z);
        InterlockedAdd(a[slot * 4u + 3u], 1u);
    }

    bool lookup(FrameData f, float3 position, float3 geometricNormal, out float3 radiance)
    {
        return lookupSamples(f, position, geometricNormal, 1.0, radiance);
    }

    bool lookupSamples(FrameData f, float3 position, float3 geometricNormal, float minimum, out float3 radiance)
    {
        radiance = float3(0, 0, 0);
        if (capacity == 0u)
            return false;
        uint index, key;
        voxel(f, position, geometricNormal, index, key);
        uint slot = find(index, key);
        if (slot == kRcNone)
            return false;
        RWStructuredBuffer<float4> d = data;
        float4 v = d[slot];
        radiance = v.rgb;
        return v.w >= minimum;
    }
};

/// The cache a table describes (written by radiance_cache.ts: uav indices of the three buffers, capacity, cell size and lod distance as float bits);
/// kInvalid or capacity 0: an empty cache that answers every lookup with "unknown".
RcView rcViewFromTable(uint table)
{
    RcView rc;
    rc.keys = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(0, 0));
    rc.accum = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(0, 0));
    rc.data = DescriptorHandle<RWStructuredBuffer<float4>>(uint2(0, 0));
    rc.capacity = 0;
    rc.cellSize = 1.0;
    rc.lodDistance = 8.0;
    rc.pad = 0;
    if (table == kRcNone)
        return rc;
    StructuredBuffer<uint> t = DescriptorHandle<StructuredBuffer<uint>>(uint2(table, 0));
    rc.capacity = t[3];
    rc.cellSize = asfloat(t[4]);
    rc.lodDistance = asfloat(t[5]);
    if (rc.capacity != 0)
    {
        rc.keys = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(t[0], 0));
        rc.accum = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(t[1], 0));
        rc.data = DescriptorHandle<RWStructuredBuffer<float4>>(uint2(t[2], 0));
    }
    return rc;
}
