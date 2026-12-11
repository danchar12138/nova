// nova/caustic (Q11, ADR 0033): the photon map of caustics. Light that a mirror, a polished metal or a glass body focuses or spreads onto a diffuse surface
// cannot be found by shadow rays (the light is a delta source behind a specular chain), so the photon pass (caustic_photons.slang) sends photons from the
// sun and the point/spot lights through those chains and deposits their flux where they land. The map is a hash of world-space voxels, like the radiance cache
// (nova/rcache): a voxel is keyed by its position quantised with a cell size that grows with the distance from the camera and by the dominant axis of the
// surface normal. It stores the irradiance (lux) the photons bring to a surface of that voxel: flux / (the mean surface area a plane of that orientation
// has in a voxel). Readers (the resolve pass, directLight of nova/rtscene) interpolate bilinearly between the four voxels around a point in the surface
// plane, which turns the box filter of the cells into a smooth estimate; the resolve pass (caustic_resolve.slang) merges each frame's photons with the history.
import nova.common;

static const uint kCausticProbes = 8;
static const float kCausticFixed = 1024.0;     // fixed point scale of the accumulated irradiance (atomic uint adds)
static const uint kCausticNone = 0xffffffffu;
/// A metal is a caustic caster (its reflection is traced by photons) when it is at least this smooth; rougher metals are lit by the sun's next event estimate.
static const float kCausticMaxRoughness = 0.15;

uint causticMix(uint x)
{
    x ^= x >> 16;
    x *= 0x7feb352du;
    x ^= x >> 15;
    x *= 0x846ca68bu;
    x ^= x >> 16;
    return x;
}

/// One source of photons: a rectangle of the sun's emission plane (the sun's rays through it hit a caster) or a cone from a point/spot light towards a caster.
/// The emitters of one light form a group; the photon's density is the sum of the densities of the group's emitters that contain it (they may overlap).
struct CausticEmitter
{
    float4 origin;    // sun: centre of the rectangle on the emission plane; local light: its position. w = 0 sun, 1 local light
    float4 axisU;     // sun: u axis scaled by the half width; local: unused. w = cumulative selection probability (inclusive)
    float4 axisV;     // sun: v axis scaled by the half height; local: cone axis (unit) with w = cosine of the cone's half angle
    float4 info;      // x = measure (sun: area in m^2, local: solid angle in sr), y = selection probability, z = local light index or atmosphere flag, w = unused
    float4 group;     // x = first emitter of the group, y = emitters in the group, zw = unused
};

/// The map a table describes.
struct CausticView
{
    DescriptorHandle<RWStructuredBuffer<uint>> keys;       // capacity hash keys, 0 = free
    DescriptorHandle<RWStructuredBuffer<uint>> accum;      // 8 uints per voxel (then 2 more: photons that found no free slot this frame, and last frame's count): fixed point r, g, b of this frame's irradiance, photon count, then the voxel's cell x, y, z and level * 8 + bucket
    DescriptorHandle<RWStructuredBuffer<uint4>> data;      // per voxel: resolved irradiance in lux (rgb as float bits) and the voxel's key (w): one fetch answers a lookup
    DescriptorHandle<RWStructuredBuffer<uint>> mask;       // occupancy of blocks of voxels: [0] = this frame's stamp, a block's entry equals the stamp when it holds a voxel
    uint capacity;                                         // a power of two; 0 = map off
    uint maskSize;                                         // entries of `mask`, a power of two
    float cellSize;                                        // meters of the finest cell
    float lodDistance;                                     // meters from the camera up to which the finest cell is used; beyond, a cell doubles with the distance

    /// Cell edge at a position (grows with the distance from the camera) and the level it belongs to.
    float cellAt(FrameData f, float3 position, out uint level)
    {
        float dist = length(position - f.cameraPosition.xyz);
        level = dist < lodDistance ? 0u : 1u + (uint)floor(log2(dist / lodDistance));
        return cellSize * exp2((float)level);
    }

    /// 0 +x, 1 -x, 2 +y, 3 -y, 4 +z, 5 -z: the dominant axis of the surface normal.
    static uint bucketOf(float3 n)
    {
        float3 a = abs(n);
        return (a.x >= a.y && a.x >= a.z) ? (n.x < 0.0 ? 1u : 0u) : (a.y >= a.z) ? (n.y < 0.0 ? 3u : 2u) : (n.z < 0.0 ? 5u : 4u);
    }

    /// The integer cell of a point: half a cell is added along the bucket's axis so a surface that lies on a cell boundary does not flicker between two voxels.
    static int3 cellOf(float3 p, uint bucket, float cell)
    {
        float3 q = p / cell;
        uint axis = bucket >> 1;
        q[axis] += (bucket & 1u) != 0u ? -0.5 : 0.5;
        return (int3)floor(q);
    }

    /// The slot a voxel starts at and its key.
    static void hashOf(int3 c, uint level, uint bucket, uint capacity, out uint index, out uint key)
    {
        uint h = causticMix(asuint(c.x) ^ causticMix(asuint(c.y) ^ causticMix(asuint(c.z) ^ causticMix(level * 8u + bucket + 0x9e3779b9u))));
        index = h & (capacity - 1u);
        // Reuse the full slot hash as the key instead of another avalanche mix. Zero is reserved for an empty slot.
        key = h == 0u ? 0xffffffffu : h;
    }

    /// The slot after `index` in the probe sequence (linear probing).
    static uint nextSlot(uint index, uint probe, uint capacity)
    {
        return (index + probe) & (capacity - 1u);
    }

    /// The entry of `mask` for the block `b` of 8 x 8 x 8 voxels (the block of a voxel `c` is `c >> 3`; never 0: that entry holds the stamp).
    static uint maskEntry(int3 b, uint level, uint bucket, uint maskSize)
    {
        uint h = causticMix(asuint(b.x) ^ causticMix(asuint(b.y) ^ causticMix(asuint(b.z) ^ causticMix(level * 8u + bucket + 0x51ed270bu))));
        return (h & (maskSize - 1u)) | 1u;
    }

    /// False when no voxel near `c` holds anything (the resolve pass stamps the blocks within two voxels of every live voxel), without touching the voxel table.
    bool nearLive(int3 c, uint level, uint bucket)
    {
        RWStructuredBuffer<uint> m = mask;
        return m[maskEntry(c >> 3, level, bucket, maskSize)] == m[0];
    }

    uint insert(uint index, uint key)
    {
        RWStructuredBuffer<uint> k = keys;
        for (uint i = 0; i < kCausticProbes; i++)
        {
            uint slot = nextSlot(index, i, capacity);
            uint prev;
            InterlockedCompareExchange(k[slot], 0u, key, prev);
            if (prev == 0u || prev == key)
                return slot;
        }
        return kCausticNone;
    }

    /// A photon of flux `power` (lux * m^2 = lumen, per channel) lands at `position` on a surface facing `normal` (towards the photon's origin).
    void deposit(FrameData f, float3 position, float3 normal, float3 power, float rounding)
    {
        if (capacity == 0u)
            return;
        uint level;
        float cell = cellAt(f, position, level);
        uint bucket = bucketOf(normal);
        uint index, key;
        int3 c = cellOf(position, bucket, cell);
        hashOf(c, level, bucket, capacity, index, key);
        uint slot = insert(index, key);
        if (slot == kCausticNone)
        {
            // The table is full around here: the photon is lost. The count (after the voxels' records) goes to the log (caustics.ts).
            RWStructuredBuffer<uint> lost = accum;
            InterlockedAdd(lost[capacity * 8u], 1u);
            return;
        }
        // Lookup bins the two coordinates orthogonal to the dominant normal axis; the represented plane area is cell^2 / |n_axis|.
        float dominantCosine = abs(normal[bucket >> 1u]);
        float area = cell * cell / max(dominantCosine, 0.05);
        float3 e = min(power / area, float3(1e6, 1e6, 1e6));
        uint3 q = (uint3)(e * kCausticFixed + rounding);
        RWStructuredBuffer<uint> a = accum;
        InterlockedAdd(a[slot * 8u + 0u], q.x);
        InterlockedAdd(a[slot * 8u + 1u], q.y);
        InterlockedAdd(a[slot * 8u + 2u], q.z);
        InterlockedAdd(a[slot * 8u + 3u], 1u);
        // Where the voxel is (every photon of the voxel writes the same values): the resolve pass stamps the block mask from it.
        a[slot * 8u + 4u] = asuint(c.x);
        a[slot * 8u + 5u] = asuint(c.y);
        a[slot * 8u + 6u] = asuint(c.z);
        a[slot * 8u + 7u] = level * 8u + bucket;
    }

    /// The irradiance (lux) the photons bring to a point of a surface facing `normal`: bilinear between the four voxels around the point in the surface plane.
    /// False when no voxel around it holds anything.
    bool lookup(FrameData f, float3 position, float3 normal, out float3 irradiance)
    {
        irradiance = float3(0, 0, 0);
        if (capacity == 0u)
            return false;
        uint level;
        float cell = cellAt(f, position, level);
        uint bucket = bucketOf(normal);
        bool live = nearLive(cellOf(position, bucket, cell), level, bucket);   // issued together with the voxel fetches below (one round trip, not two)
        uint axis = bucket >> 1;
        uint ua = (axis + 1u) % 3u, va = (axis + 2u) % 3u;
        float2 t = float2(position[ua], position[va]) / cell - 0.5;
        int2 i0 = (int2)floor(t);
        float2 w = t - float2(i0);
        RWStructuredBuffer<uint4> d = data;
        uint idx[4], keyOf[4];
        float wt[4];
        uint4 first[4];
        // The first probe of the four voxels is fetched together (independent loads); only a collision walks on.
        [unroll]
        for (uint k = 0; k < 4u; k++)
        {
            uint di = k & 1u, dj = k >> 1u;
            wt[k] = (di != 0u ? w.x : 1.0 - w.x) * (dj != 0u ? w.y : 1.0 - w.y);
            float pu = (float(i0.x + int(di)) + 0.5) * cell, pv = (float(i0.y + int(dj)) + 0.5) * cell;
            // The point of the surface plane (through `position`, normal `normal`) above that cell centre.
            float pa = position[axis] - (normal[ua] * (pu - position[ua]) + normal[va] * (pv - position[va])) / (abs(normal[axis]) > 0.05 ? normal[axis] : 0.05);
            float3 q = position;
            q[ua] = pu;
            q[va] = pv;
            q[axis] = pa;
            hashOf(cellOf(q, bucket, cell), level, bucket, capacity, idx[k], keyOf[k]);
            first[k] = wt[k] > 0.0 ? d[idx[k]] : uint4(0, 0, 0, 0);
        }
        bool any = false;
        [unroll]
        for (uint k = 0; k < 4u; k++)
        {
            if (wt[k] <= 0.0 || !live)
                continue;
            uint4 v = first[k];
            uint probe = 0;
            while (v.w != keyOf[k] && v.w != 0u && ++probe < kCausticProbes)
                v = d[nextSlot(idx[k], probe, capacity)];
            if (v.w == keyOf[k])
            {
                irradiance += asfloat(v.xyz) * wt[k];
                any = true;
            }
        }
        return any;
    }

    /// One voxel at a point moved randomly inside the surface plane by `u` (uniform in +-half a cell): the voxels are picked with exactly the bilinear weights of `lookup`,
    /// so the average over frames and pixels is the same, at a quarter of the memory traffic. For indirect light and hits seen in mirrors, whose noise the denoisers average.
    bool lookupStochastic(FrameData f, float3 position, float3 normal, float2 u, out float3 irradiance)
    {
        irradiance = float3(0, 0, 0);
        if (capacity == 0u)
            return false;
        uint level;
        float cell = cellAt(f, position, level);
        uint bucket = bucketOf(normal);
        uint axis = bucket >> 1;
        uint ua = (axis + 1u) % 3u, va = (axis + 2u) % 3u;
        float pu = position[ua] + (u.x - 0.5) * cell, pv = position[va] + (u.y - 0.5) * cell;
        float3 q = position;
        q[ua] = pu;
        q[va] = pv;
        q[axis] = position[axis] - (normal[ua] * (pu - position[ua]) + normal[va] * (pv - position[va])) / (abs(normal[axis]) > 0.05 ? normal[axis] : 0.05);
        uint index, key;
        hashOf(cellOf(q, bucket, cell), level, bucket, capacity, index, key);
        RWStructuredBuffer<uint4> d = data;
        uint4 v = d[index];
        uint probe = 0;
        while (v.w != key && v.w != 0u && ++probe < kCausticProbes)
            v = d[nextSlot(index, probe, capacity)];
        if (v.w != key)
            return false;
        irradiance = asfloat(v.xyz);
        return true;
    }
};

/// The map a table describes (written by caustics.ts: uav indices of keys, accumulator and data, capacity, cell size and lod distance as float bits, uav index of the block mask, its size);
/// kInvalid or capacity 0: an empty map that holds nothing.
CausticView causticViewFromTable(uint table)
{
    CausticView c;
    c.keys = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(0, 0));
    c.accum = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(0, 0));
    c.data = DescriptorHandle<RWStructuredBuffer<uint4>>(uint2(0, 0));
    c.mask = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(0, 0));
    c.capacity = 0;
    c.maskSize = 2;
    c.cellSize = 0.04;
    c.lodDistance = 8.0;
    if (table == kCausticNone)
        return c;
    StructuredBuffer<uint> t = DescriptorHandle<StructuredBuffer<uint>>(uint2(table, 0));
    c.capacity = t[3];
    c.cellSize = asfloat(t[4]);
    c.lodDistance = asfloat(t[5]);
    if (c.capacity != 0)
    {
        c.keys = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(t[0], 0));
        c.accum = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(t[1], 0));
        c.data = DescriptorHandle<RWStructuredBuffer<uint4>>(uint2(t[2], 0));
        c.mask = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(t[6], 0));
        c.maskSize = t[7];
    }
    return c;
}
