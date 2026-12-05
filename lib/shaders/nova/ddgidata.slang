// nova/ddgidata: dynamic diffuse global illumination (DDGI) probe grid, lookup side. The probes are updated by ddgi_trace.slang and
// ddgi_blend.slang (CPU side: lib/nova/render/ddgi.ts, keep the layouts in sync). The grid is a set of camera following cascades; every
// probe stores cosine convolved radiance (E / pi, octahedral map) and the mean and mean square distance to the nearest surface (for
// the Chebyshev visibility test), both in atlases with one tile per probe and a one texel border for filtering.
import nova.common;

static const uint kDdgiIrrN = 8;     // interior texels per side of an irradiance tile
static const uint kDdgiVisN = 12;    // interior texels per side of a visibility tile

struct DdgiData
{
    uint4 head;      // x enabled, y cascades, z irradiance srv, w visibility srv
    uint4 head2;     // x sampler (linear clamp), y rays per probe, z atlas tiles per row (nx * ny), w 1 = discard history (reset)
    uint4 counts;    // probes per axis nx, ny, nz, and probes per cascade
    float4 tuning;   // x hysteresis, y normal bias (fraction of the spacing), z view bias (fraction), w visibility distance (spacings)
    int4 base[3];    // xyz: world cell of slot 0 of each cascade (the camera is near the middle)
    int4 prevBase[3];
    float4 spacing;  // meters between probes, per cascade
    float4 rot0;     // random rotation of the ray directions, rows
    float4 rot1;
    float4 rot2;
};

float2 octEncode(float3 n)
{
    n /= (abs(n.x) + abs(n.y) + abs(n.z));
    float2 e = n.xy;
    if (n.z < 0.0)
        e = (1.0 - abs(e.yx)) * float2(e.x >= 0.0 ? 1.0 : -1.0, e.y >= 0.0 ? 1.0 : -1.0);
    return e;
}

int3 ddgiPosMod(int3 a, int3 n)
{
    return ((a % n) + n) % n;
}

float3 sphericalFibonacci(float i, float n)
{
    const float kPhi = 1.61803398875;
    float phi = 6.28318530718 * frac(i * (kPhi - 1.0));
    float cosT = 1.0 - (2.0 * i + 1.0) / n;
    float sinT = sqrt(saturate(1.0 - cosT * cosT));
    return float3(cos(phi) * sinT, sin(phi) * sinT, cosT);
}

float3 ddgiRayDirection(DdgiData d, uint ray)
{
    float3 v = sphericalFibonacci(float(ray), float(d.head2.y));
    return normalize(float3(dot(d.rot0.xyz, v), dot(d.rot1.xyz, v), dot(d.rot2.xyz, v)));
}

/// Slot (x, y, z in the grid arrays) of probe `index` of a cascade.
int3 ddgiSlotOf(DdgiData d, uint local)
{
    uint nx = d.counts.x, ny = d.counts.y;
    return int3(local % nx, (local / nx) % ny, local / (nx * ny));
}

/// World cell of the probe stored in `slot` of `cascade` (the grid scrolls: slots are reused toroidally).
int3 ddgiCellOf(DdgiData d, uint cascade, int3 slot, int3 base)
{
    int3 n = int3(d.counts.xyz);
    return base + ddgiPosMod(slot - base, n);
}

/// The grid is shifted by a fraction of a cell on every axis: scenes are authored on round numbers, so probes on the integer grid would
/// sit exactly in floors and walls (y = 0) and light them with their own rays.
static const float3 kDdgiGridOffset = float3(0.31, 0.37, 0.43);

float3 ddgiProbePosition(DdgiData d, uint cascade, int3 cell)
{
    return (float3(cell) + kDdgiGridOffset) * d.spacing[cascade];
}

/// Tile of a probe in the atlases, in tiles.
uint2 ddgiTile(DdgiData d, uint cascade, int3 slot)
{
    return uint2(slot.x + d.counts.x * slot.y, slot.z + cascade * d.counts.z);
}

float2 ddgiAtlasUv(DdgiData d, uint2 tile, float2 oct, uint n)
{
    uint t = n + 2;
    float2 size = float2(d.head2.z * t, d.counts.z * d.head.y * t);
    return (float2(tile * t) + 1.0 + (oct * 0.5 + 0.5) * float(n)) / size;
}

struct DdgiResult
{
    float3 irradiance;   // E / pi, before exposure
    float coverage;      // how much of it the probes cover (the rest is for the caller to fill with the sky)
    float skyVisibility; // fraction of the sky seen along `skyDir` (0..1; 1 where the probes do not cover)
};

/// Diffuse indirect light at `position` and the sky visibility along `skyDir` (for specular occlusion). `viewDir` points from the
/// surface to the viewer.
DdgiResult ddgiSample(DdgiData d, float3 position, float3 normal, float3 viewDir, float3 skyDir)
{
    float3 accum = float3(0, 0, 0);
    float skyAccum = 0.0;
    float remaining = 1.0;
    SamplerState samp = samplerState(d.head2.x);
    Texture2D<float4> irrTex = texture2D(d.head.z);
    Texture2D<float4> visTex = texture2D(d.head.w);
    int3 n = int3(d.counts.xyz);
    for (uint c = 0; c < d.head.y && remaining > 0.001; c++)
    {
        float s = d.spacing[c];
        float3 biased = position + (normal * d.tuning.y + viewDir * d.tuning.z) * s;
        float3 g = biased / s - kDdgiGridOffset - float3(d.base[c].xyz);
        float3 hi = float3(n) - 1.0 - g;
        float edge = min(min(g.x, min(g.y, g.z)), min(hi.x, min(hi.y, hi.z)));
        if (edge < 0.0)
            continue;
        float cover = saturate(edge / 2.0);
        int3 i0 = clamp(int3(floor(g)), int3(0, 0, 0), n - 2);
        float3 f = saturate(g - float3(i0));
        float3 sum = float3(0, 0, 0);
        float skySum = 0.0;
        float wsum = 0.0;
        for (uint k = 0; k < 8; k++)
        {
            int3 off = int3(k & 1, (k >> 1) & 1, k >> 2);
            int3 cell = d.base[c].xyz + i0 + off;
            int3 slot = ddgiPosMod(cell, n);
            float3 probe = ddgiProbePosition(d, c, cell);
            float3 tri = lerp(1.0 - f, f, float3(off));
            float w = tri.x * tri.y * tri.z;
            float3 toProbe = probe - position;
            float3 dirToProbe = normalize(toProbe + 1e-6);
            w *= sq(max(0.0001, (dot(dirToProbe, normal) + 1.0) * 0.5)) + 0.2;
            uint2 tile = ddgiTile(d, c, slot);
            float3 fromProbe = biased - probe;
            float dist = length(fromProbe);
            float2 vis = visTex.SampleLevel(samp, ddgiAtlasUv(d, tile, octEncode(fromProbe / max(dist, 1e-5)), kDdgiVisN), 0).rg;
            if (dist > vis.x)
            {
                float variance = abs(sq(vis.x) - vis.y);
                float cheb = variance / (variance + sq(dist - vis.x));
                w *= max(cheb * cheb * cheb, 0.0);
            }
            w = max(w, 1e-6);
            sum += irrTex.SampleLevel(samp, ddgiAtlasUv(d, tile, octEncode(normal), kDdgiIrrN), 0).rgb * w;
            skySum += visTex.SampleLevel(samp, ddgiAtlasUv(d, tile, octEncode(skyDir), kDdgiVisN), 0).b * w;
            wsum += w;
        }
        accum += sum / wsum * cover * remaining;
        skyAccum += skySum / wsum * cover * remaining;
        remaining *= 1.0 - cover;
    }
    DdgiResult r;
    r.irradiance = accum;
    r.coverage = 1.0 - remaining;
    r.skyVisibility = skyAccum + remaining;
    return r;
}

float4 ddgiIrradiance(DdgiData d, float3 position, float3 normal, float3 viewDir)
{
    DdgiResult r = ddgiSample(d, position, normal, viewDir, normal);
    return float4(r.irradiance, r.coverage);
}
