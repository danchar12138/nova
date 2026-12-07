// Clustered light culling (raster and hybrid lighting; layout in nova/lightgrid). One thread group (one wave) per screen tile:
//  1. the 32 threads test every light against the tile frustum (all depths) and set the light's bit in a group shared mask;
//  2. thread t is depth slice t of the tile: it walks the set bits in ascending light order and keeps the lights whose range reaches the slice
//     (counts first, then takes room in the list with one atomic add and writes the indices).
// Lights without a finite range (directional, rectangle, range 0) are in every list. A list that does not fit is marked kLightListAll.
import nova.common;
import nova.lightgrid;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<RWStructuredBuffer<uint>> grid;
    uint lightCount;
    uint tilesX;
    uint tilesY;
    uint tileSize;
    uint width;
    uint height;
    uint listCapacity;   // entries
    float zNear;
    float sliceScale;
    float p00;           // the (jittered) projection: x / depth = (ndc.x + p02) / p00, y / depth = (ndc.y + p12) / p11
    float p02;
    float p11;
    float p12;
};
ConstantBuffer<Params> p : register(b0);

static const uint kMaxLights = 16384u;
groupshared uint gMask[kMaxLights / 32u];

[shader("compute")]
[numthreads(1, 1, 1)]
void reset(uint3 id : SV_DispatchThreadID)
{
    p.grid[0] = p.tilesX;
    p.grid[1] = p.tilesY;
    p.grid[2] = p.tileSize;
    p.grid[3] = asuint(p.zNear);
    p.grid[4] = asuint(p.sliceScale);
    p.grid[8] = 0u;
}

bool unbounded(LightData l)
{
    return l.type >= 2u || l.range <= 0.0;
}

[shader("compute")]
[numthreads(32, 1, 1)]
void cull(uint3 gid : SV_GroupID, uint3 tid : SV_GroupThreadID)
{
    uint tile = gid.x;
    uint t = tid.x;
    uint tx = tile % p.tilesX, ty = tile / p.tilesX;
    FrameData f = p.frame[0];
    uint words = (p.lightCount + 31u) >> 5;
    for (uint w = t; w < words; w += 32u)
        gMask[w] = 0u;
    GroupMemoryBarrierWithGroupSync();

    // The tile's four side planes (through the camera, normals pointing inside), one pixel wider than the tile.
    float px0 = float(tx * p.tileSize) - 1.0, px1 = float((tx + 1u) * p.tileSize) + 1.0;
    float py0 = float(ty * p.tileSize) - 1.0, py1 = float((ty + 1u) * p.tileSize) + 1.0;
    float xl = ((px0 / float(p.width)) * 2.0 - 1.0 + p.p02) / p.p00;
    float xr = ((px1 / float(p.width)) * 2.0 - 1.0 + p.p02) / p.p00;
    float yt = (1.0 - (py0 / float(p.height)) * 2.0 + p.p12) / p.p11;
    float yb = (1.0 - (py1 / float(p.height)) * 2.0 + p.p12) / p.p11;
    float3 nl = normalize(float3(1.0, 0.0, xl)), nr = normalize(float3(-1.0, 0.0, -xr));
    float3 nb = normalize(float3(0.0, 1.0, yb)), nt = normalize(float3(0.0, -1.0, -yt));

    for (uint i = t; i < p.lightCount; i += 32u)
    {
        LightData l = p.lights[i];
        bool hit = true;
        if (!unbounded(l))
        {
            float3 c = mul(f.view, float4(l.position, 1.0)).xyz;
            float r = l.range * 1.002 + 0.01;
            hit = dot(nl, c) >= -r && dot(nr, c) >= -r && dot(nb, c) >= -r && dot(nt, c) >= -r;
        }
        if (hit)
            InterlockedOr(gMask[i >> 5], 1u << (i & 31u));
    }
    GroupMemoryBarrierWithGroupSync();

    float z0 = t == 0u ? -1e30 : p.zNear * exp(float(t) / p.sliceScale);
    float z1 = t == kLightSlices - 1u ? 1e30 : p.zNear * exp(float(t + 1u) / p.sliceScale);
    uint listBase = kLightGridRecords + p.tilesX * p.tilesY * kLightSlices * 2u;
    uint cluster = tile * kLightSlices + t;
    uint recordWord = kLightGridRecords + cluster * 2u;
    uint count = 0u;
    uint offset = 0u;
    for (uint pass = 0u; pass < 2u; pass++)
    {
        if (pass == 1u)
        {
            if (count == 0u)
            {
                p.grid[recordWord] = 0u;
                p.grid[recordWord + 1u] = 0u;
                return;
            }
            InterlockedAdd(p.grid[8], count, offset);
            if (offset + count > p.listCapacity)
            {
                p.grid[recordWord] = 0u;
                p.grid[recordWord + 1u] = kLightListAll;
                return;
            }
            p.grid[recordWord] = listBase + offset;
            p.grid[recordWord + 1u] = count;
        }
        uint n = 0u;
        for (uint w2 = 0u; w2 < words; w2++)
        {
            uint bits = gMask[w2];
            while (bits != 0u)
            {
                uint b = firstbitlow(bits);
                bits &= bits - 1u;
                uint li = w2 * 32u + b;
                LightData l = p.lights[li];
                bool keep = true;
                if (!unbounded(l))
                {
                    float d = -mul(f.view, float4(l.position, 1.0)).z;
                    float r = l.range * 1.002 + 0.01;
                    keep = d + r >= z0 && d - r <= z1;
                }
                if (keep)
                {
                    if (pass == 1u)
                        p.grid[listBase + offset + n] = li;
                    n++;
                }
            }
        }
        count = n;
    }
}
