// DDGI probe update, step 2: folds the rays of ddgi_trace.slang into the irradiance (mode 0) or visibility (mode 1) atlas with
// exponential history. Border texels are computed from the direction of the interior texel they mirror, so the borders need no copy.
import nova.common;
import nova.ddgidata;

struct Params
{
    DescriptorHandle<StructuredBuffer<DdgiData>> ddgi;
    DescriptorHandle<StructuredBuffer<float4>> rays;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint mode;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

// Interior texel (0..n-1) a tile texel (0..n+1) represents.
int2 mirrored(int2 t, int n)
{
    int2 i = t - 1;
    bool bx = i.x < 0 || i.x >= n;
    bool by = i.y < 0 || i.y >= n;
    if (bx && by)
        return int2(i.x < 0 ? n - 1 : 0, i.y < 0 ? n - 1 : 0);
    if (bx)
        return int2(i.x < 0 ? 0 : n - 1, n - 1 - i.y);
    if (by)
        return int2(n - 1 - i.x, i.y < 0 ? 0 : n - 1);
    return i;
}

// The ray directions of the probe update (a spherical Fibonacci point and the frame's rotation) are the same for every texel and every probe: each group computes the
// directions of a chunk of rays once into group shared memory instead of every texel recomputing them per ray (sin, cos, sqrt, normalize per texel and ray, which was
// the larger part of the pass), and the powers of the visibility weights are products (c^50 = c^32 c^16 c^2, c^6 = (c^2)^3), not pow.
static const uint kBlendChunk = 128;
groupshared float3 gRayDir[kBlendChunk];

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID, uint gi : SV_GroupIndex)
{
    DdgiData d = p.ddgi[0];
    uint rayCount = d.head2.y;
    uint n = p.mode == 0 ? kDdgiIrrN : kDdgiVisN;
    uint tileSize = n + 2;
    uint2 tile = id.xy / tileSize;
    uint cascade = tile.y / d.counts.z;
    bool live = id.x < p.size.x && id.y < p.size.y && cascade < d.head.y;   // no early return: every thread of the group reaches the barriers
    int2 texel = int2(id.xy % tileSize);
    int2 interior = mirrored(texel, int(n));
    float3 dir = octDecode((float2(interior) + 0.5) / float(n) * 2.0 - 1.0);

    uint sx = tile.x % d.counts.x, sy = tile.x / d.counts.x;
    uint sz = tile.y % d.counts.z;
    int3 slot = int3(sx, sy, sz);
    uint probe = cascade * d.counts.w + sx + d.counts.x * (sy + d.counts.y * sz);
    bool reset = live && (d.head2.w != 0 || any(ddgiCellOf(d, cascade, slot, d.base[cascade].xyz) != ddgiCellOf(d, cascade, slot, d.prevBase[cascade].xyz)));

    StructuredBuffer<float4> rays = p.rays;
    float3 sum = float3(0, 0, 0);
    float wsum = 0.0;
    float sky = 0.0, skyW = 0.0;
    for (uint chunk = 0; chunk < rayCount; chunk += kBlendChunk)
    {
        GroupMemoryBarrierWithGroupSync();
        for (uint k = gi; k < kBlendChunk && chunk + k < rayCount; k += 64)
            gRayDir[k] = ddgiRayDirection(d, chunk + k);
        GroupMemoryBarrierWithGroupSync();
        if (live)
        {
            uint count = min(kBlendChunk, rayCount - chunk);
            for (uint r = 0; r < count; r++)
            {
                float4 ray = rays[probe * rayCount + chunk + r];
                float c = max(0.0, dot(dir, gRayDir[r]));
                if (p.mode == 0)
                {
                    sum += ray.rgb * c;
                }
                else
                {
                    float dist = abs(ray.w);
                    float c2 = c * c, c4 = c2 * c2, c8 = c4 * c4, c16 = c8 * c8, c32 = c16 * c16;
                    float w = c32 * c16 * c2;           // pow(c, 50)
                    sum += float3(dist, dist * dist, 0.0) * w;
                    wsum += w;
                    float ws = c4 * c2;                 // pow(c, 6): wide lobe, how much of the sky this direction sees
                    sky += (ray.w < 0.0 ? 1.0 : 0.0) * ws;
                    skyW += ws;
                }
            }
        }
    }
    if (!live)
        return;
    float3 value = p.mode == 0 ? sum * (4.0 / float(rayCount)) : (wsum > 1e-6 ? float3(sum.xy / wsum, sky / max(skyW, 1e-6)) : float3(0, 0, 0));

    RWTexture2D<float4> output = p.output;
    float4 old = output[id.xy];
    float count = reset ? 0.0 : old.a;
    float keep = min(d.tuning.x, count / (count + 1.0));
    float3 result = lerp(value, old.rgb, keep);
    output[id.xy] = float4(result, min(count + 1.0, 4096.0));
}
