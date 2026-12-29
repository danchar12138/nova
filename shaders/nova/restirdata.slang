// nova/restirdata: ReSTIR DI shared pieces. The light set (a cloud of point lights and the triangles of emissive meshes), the
// camera centered grid that bounds which lights reach a point (each cell lists the lights whose range overlaps it), the reservoirs and the
// light evaluation used by the temporal / spatial passes. Reference: Bitterli et al. 2020, "Spatiotemporal reservoir resampling for
// real-time ray tracing with dynamic direct lighting"; the grid replaces the presampled light tiles of RTXDI so 10^5 short range lights stay cheap.
import nova.common;
import nova.pbr;
import nova.rtscene;

struct RestirParams
{
    float4 gridOrigin;   // xyz = world position of the grid's minimum corner, w = cell size (m)
    uint4 gridDims;      // x, y, z cells, w = lights per cell
    uint cloudCount;     // point lights; light index i < cloudCount is a point light, else triangle i - cloudCount
    uint triCount;
    uint candidates;     // initial candidates per pixel
    uint flags;          // bit 0: no temporal history this frame
    float4 misc;         // x = spatial radius (pixels), y = temporal history cap (frames), z = max radiance, w = unused
};

// Slots of the table of heap indices (uint32) the passes read their buffers through (engine/render/restir.ts).
static const uint kRsParams = 0;
static const uint kRsCloudPos = 1;
static const uint kRsCloudCol = 2;
static const uint kRsTris = 3;
static const uint kRsCellCount = 4;
static const uint kRsCellLights = 5;
static const uint kRsReservoirPrev = 6;
static const uint kRsGeomPrev = 7;
static const uint kRsReservoirA = 8;
static const uint kRsGeomCur = 9;

static const uint kNoLight = 0xffffffffu;

// ---- grid --------------------------------------------------------------------------------------------------------------------
int3 rsCellOf(RestirParams rp, float3 p)
{
    return int3(floor((p - rp.gridOrigin.xyz) / rp.gridOrigin.w));
}

bool rsCellValid(RestirParams rp, int3 c)
{
    return all(c >= 0) && all(c < int3(rp.gridDims.xyz));
}

uint rsCellIndex(RestirParams rp, int3 c)
{
    return (uint(c.z) * rp.gridDims.y + uint(c.y)) * rp.gridDims.x + uint(c.x);
}

// ---- lights ------------------------------------------------------------------------------------------------------------------
struct LightEval
{
    float3 L;        // unit, surface toward the sample point
    float dist;
    float3 Li;       // light arriving as the BSDF expects it (evalDirect's lightColor): includes 1/d^2, cos at the light, range window
    float jacobian;  // area of the triangle (the sample is uniform on it), 1 for point lights
    float3 shadowEndpoint;
};

// The orientation is packed beside RGB: 0 emits on both sides, +/-1 selects a world winding.
float rsFacing(float cosine, float side)
{
    return side == 0.0 ? abs(cosine) : cosine * side;
}

/// Evaluates sample (u, v) of light `index` from the surface point `P`.
LightEval rsEvalLight(StructuredBuffer<float4> cloudPos, StructuredBuffer<float4> cloudCol, StructuredBuffer<float4> tris, uint cloudCount, uint index, float2 uv, float3 P)
{
    LightEval e;
    e.jacobian = 1.0;
    if (index < cloudCount)
    {
        float4 pr = cloudPos[index];
        float4 cr = cloudCol[index];
        float3 toLight = pr.xyz - P;
        float d2 = max(dot(toLight, toLight), 1e-4);
        e.dist = sqrt(d2);
        e.L = toLight / e.dist;
        e.shadowEndpoint = pr.xyz;
        e.Li = cr.rgb * (rangeWindow(e.dist, pr.w) / d2);
    }
    else
    {
        uint t = (index - cloudCount) * 4;
        float4 a = tris[t], b = tris[t + 1], c = tris[t + 2], d = tris[t + 3];
        float2 s = uv;
        if (s.x + s.y > 1.0)
            s = 1.0 - s;
        float3 x = a.xyz + c.xyz * s.x + d.xyz * s.y;
        float3 cr = cross(c.xyz, d.xyz);
        float cl = max(length(cr), 1e-12);
        float3 n = cr / cl;
        float3 toLight = x - P;
        float d2 = max(dot(toLight, toLight), 1e-4);
        e.dist = sqrt(d2);
        e.L = toLight / e.dist;
        // Offset an area sample toward its receiver by the reconstruction uncertainty
        // of the triangle. A point emitter has no surface to intersect at the endpoint.
        float3 error = (abs(a.xyz) + abs(c.xyz) + abs(d.xyz)) * 9.53674316e-7;
        float side = dot(n, -e.L) >= 0.0 ? 1.0 : -1.0;
        e.shadowEndpoint = x + n * (side * dot(abs(n), error));
        e.jacobian = 0.5 * cl;
        e.Li = b.rgb * (saturate(rsFacing(dot(n, -e.L), b.w)) * rangeWindow(e.dist, a.w) / d2);
    }
    return e;
}

// Trace the segment from the actual offset origin. With an unnormalized direction
// the sample is at t=1 at any scale. Exclude only the endpoint, not a world-space gap.
bool rsBlocked(RtScene sc, float3 position, float3 normal, LightEval e, inout Rng rng)
{
    if (dot(e.L, normal) <= 0.0) return true;
    float3 origin = offsetOrigin(position, normal);
    float3 segment = e.shadowEndpoint - origin;
    if (dot(segment, normal) <= 0.0) return false;
    return occludedMask(sc, origin, segment, asfloat(0x3f7fffffu), 2u, rng);
}

float rsLum(float3 c) { return dot(c, float3(0.2126, 0.7152, 0.0722)); }

/// Unshadowed target function: luminance of the light the BSDF reflects toward the viewer.
float rsTarget(BsdfInputs b, LightEval e)
{
    float3 d, s;
    evalDirectSplit(b, e.L, e.Li, d, s);
    return rsLum(d + s);
}

// ---- reservoirs --------------------------------------------------------------------------------------------------------------
struct Reservoir
{
    uint light;      // kNoLight: empty
    float2 uv;
    float W;         // unbiased contribution weight
    float M;         // number of candidates this reservoir stands for
    float wSum;
    float pHat;      // target function of the selected sample (at the surface it was chosen for)
};

Reservoir rsEmpty()
{
    Reservoir r;
    r.light = kNoLight; r.uv = float2(0, 0); r.W = 0; r.M = 0; r.wSum = 0; r.pHat = 0;
    return r;
}

bool rsUpdate(inout Reservoir r, uint light, float2 uv, float weight, float pHat, float xi)
{
    r.wSum += weight;
    if (xi * r.wSum < weight)
    {
        r.light = light; r.uv = uv; r.pHat = pHat;
        return true;
    }
    return false;
}

Reservoir rsLoad(StructuredBuffer<float4> buf, uint pixelIndex)
{
    float4 a = buf[pixelIndex * 2], b = buf[pixelIndex * 2 + 1];
    Reservoir r;
    r.light = asuint(a.x); r.uv = a.yz; r.W = a.w; r.M = b.x; r.wSum = 0; r.pHat = b.y;
    return r;
}

void rsStore(RWStructuredBuffer<float4> buf, uint pixelIndex, Reservoir r)
{
    buf[pixelIndex * 2] = float4(asfloat(r.light), r.uv, r.W);
    buf[pixelIndex * 2 + 1] = float4(r.M, r.pHat, 0, 0);
}

// ---- G-buffer the passes share (written by pass A) ---------------------------------------------------------------------------
float2 rsOctEncode(float3 n)
{
    n /= abs(n.x) + abs(n.y) + abs(n.z);
    float2 e = n.z >= 0.0 ? n.xy : (1.0 - abs(n.yx)) * float2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0);
    return e * 0.5 + 0.5;
}

float3 rsOctDecode(float2 f)
{
    f = f * 2.0 - 1.0;
    float3 n = float3(f.x, f.y, 1.0 - abs(f.x) - abs(f.y));
    float t = saturate(-n.z);
    n.x += n.x >= 0.0 ? -t : t;
    n.y += n.y >= 0.0 ? -t : t;
    return normalize(n);
}

/// Position and normal of a pixel in four words; bit 31 marks a reusable surface (0: empty, kRsDirect: resolved).
uint4 rsPackGeom(float3 position, float3 normal)
{
    uint2 o = uint2(saturate(rsOctEncode(normal)) * 4095.0 + 0.5);
    return uint4(asuint(position.x), asuint(position.y), asuint(position.z), o.x | (o.y << 12) | 0x80000000u);
}

struct Geom
{
    bool valid;
    float3 position;
    float3 normal;
};

Geom rsUnpackGeom(uint4 g)
{
    Geom o;
    o.valid = (g.w & 0x80000000u) != 0u;
    o.position = float3(asfloat(g.x), asfloat(g.y), asfloat(g.z));
    o.normal = rsOctDecode(float2(g.w & 4095u, (g.w >> 12) & 4095u) / 4095.0);
    return o;
}

// No temporal/spatial reservoir reuse for a fully enumerated point set. The first pass can use
// its two float4 reservoir records for the full material response. Neighbours see invalid geometry.
static const uint kRsDirect = 1u;

uint rsCandidate(StructuredBuffer<uint> indices, bool globalDomain, uint cell, uint sharedCell, uint capacity, uint localCount, uint slot)
{
    if (globalDomain) return slot;
    return indices[slot < localCount ? cell * capacity + slot : sharedCell * capacity + (slot - localCount)];
}

// Shared by the guide's temporal pass and additional receivers without a matching history.
Reservoir rsInitial(StructuredBuffer<uint> table, RestirParams rp, StructuredBuffer<float4> cloudPos,
                    StructuredBuffer<float4> cloudCol, StructuredBuffer<float4> tris, RtScene sc,
                    BsdfInputs b, float3 P, float3 geometricNormal, inout Rng rng, out bool direct, out float3 diffuse, out float3 specular, out bool deterministic)
{
    diffuse = specular = 0;
    deterministic = true;
    StructuredBuffer<uint> cellCount = DescriptorHandle<StructuredBuffer<uint>>(uint2(table[kRsCellCount], 0));
    StructuredBuffer<uint> cellLights = DescriptorHandle<StructuredBuffer<uint>>(uint2(table[kRsCellLights], 0));
    // Initial candidates: uniform over the lights listed in this point's cell.
    Reservoir r = rsEmpty();
    int3 cellCoord = rsCellOf(rp, P);
    // The grid is an acceleration structure. A truncated list has zero probability
    // for omitted lights, so use the complete source domain and its matching PDF.
    bool globalDomain = !rsCellValid(rp, cellCoord);
    uint cell = globalDomain ? 0u : rsCellIndex(rp, cellCoord);
    uint sharedCell = rp.gridDims.x * rp.gridDims.y * rp.gridDims.z;
    uint population = cellCount[cell], unlimited = cellCount[sharedCell];
    globalDomain = globalDomain || max(population, unlimited) > rp.gridDims.w;
    uint n = globalDomain ? rp.cloudCount + rp.triCount : population + unlimited;
    // Filter bounded cell lists before sampling. The mask records eligible slots,
    // so the BSDF budget and inverse PDF only count lights that can reach P.
    uint2 mask = 0;
    bool compact = n <= 64u && (n + 7u) / 8u <= rp.candidates;
    bool area = false;
    direct = compact;
    if (compact)
    {
        for (uint j = 0; j < n; ++j)
        {
            uint candidate = rsCandidate(cellLights, globalDomain, cell, sharedCell, rp.gridDims.w, population, j);
            if (candidate < rp.cloudCount)
            {
                float4 pr = cloudPos[candidate];
                float3 delta = pr.xyz - P;
                if (pr.w > 0 && dot(delta, delta) >= pr.w * pr.w) continue;
            }
            else
            {
                // Plane orientation is constant across the triangle. Reject by a conservative
                // distance bound, never by its centre or one random sample of its area.
                uint t = (candidate - rp.cloudCount) * 4u;
                float4 a = tris[t];
                float3 u = tris[t+2].xyz, v = tris[t+3].xyz;
                float3 relative = P - a.xyz;
                if (rsFacing(dot(cross(u,v), relative), tris[t+1].w) <= 0.0) continue;
                float3 gap = relative - clamp(relative, min(0.0,min(u,v)), max(0.0,max(u,v)));
                if (a.w > 0 && dot(gap,gap) >= a.w * a.w) continue;
                area = true;
            }
            mask[j >> 5] |= 1u << (j & 31u);
        }
        n = countbits(mask.x) + countbits(mask.y);
        direct = direct && !area && n <= rp.candidates;
    }
    // Two visibility queries are already budgeted for initial and spatial sampling
    // on the guide. Spend them on distinct emitters when that resolves the full set.
    uint first = kNoLight, second = kNoLight;
    if (n > 0)
    {
        float phase = nextFloat(rng);
        uint count = compact && !area ? min(n, rp.candidates) : rp.candidates;
        uint rank = 0;
        for (uint m = 0; m < count; m++)
        {
            // Ranks are nondecreasing. Repeated ranks sample different locations on an area light.
            uint slot = n == count ? m : min(uint((float(m) + phase) * float(n) / float(count)), n - 1);
            if (compact)
            {
                while (rank < slot)
                {
                    uint skip = mask.x != 0u ? 0u : 1u;
                    mask[skip] &= mask[skip] - 1u;
                    ++rank;
                }
                uint word = mask.x != 0u ? 0u : 1u;
                slot = word * 32u + firstbitlow(mask[word]);
            }
            uint light = rsCandidate(cellLights, globalDomain, cell, sharedCell, rp.gridDims.w, population, slot);
            float2 uv = float2(nextFloat(rng), nextFloat(rng));
            LightEval e = rsEvalLight(cloudPos, cloudCol, tris, rp.cloudCount, light, uv, P);
            float pHat = rsTarget(b, e);
            if (direct && pHat > 0.0)
            {
                if (first == kNoLight) first = light;
                else if (second == kNoLight) second = light;
                else direct = false;
            }
            rsUpdate(r, light, uv, pHat * e.jacobian * float(n), pHat, nextFloat(rng));
        }
        r.M = float(count);
        r.W = r.pHat > 0.0 ? r.wSum / (r.M * r.pHat) : 0.0;
    }
    uint winner = direct ? first : r.light;
    for (uint i = 0; i < (direct && second != kNoLight ? 2u : 1u); ++i)
    {
        uint light = i == 0 ? winner : second;
        if (light == kNoLight) break;
        LightEval e = rsEvalLight(cloudPos, cloudCol, tris, rp.cloudCount, light, r.uv, P);
        uint state = rng.state;
        bool blocked = rsBlocked(sc, P, geometricNormal, e, rng);
        // A stochastic alpha test needs denoising even when every light was visited.
        deterministic = deterministic && state == rng.state;
        if (!direct) { if (blocked) r.W = 0.0; break; }
        if (!blocked)
        {
            float3 d, sp;
            evalDirectSplit(b, e.L, e.Li, d, sp);
            diffuse += d;
            specular += sp;
        }
    }
    return r;
}

void rsIndependent(uint grid, RtScene sc, BsdfInputs b, float3 position, float3 geometricNormal,
                   inout Rng rng, out float3 diffuse, out float3 specular)
{
    diffuse = specular = float3(0);
    StructuredBuffer<uint> table = DescriptorHandle<StructuredBuffer<uint>>(uint2(grid, 0));
    StructuredBuffer<RestirParams> params = DescriptorHandle<StructuredBuffer<RestirParams>>(uint2(table[kRsParams], 0));
    RestirParams rp = params[0];
    StructuredBuffer<float4> cloudPos = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsCloudPos], 0));
    StructuredBuffer<float4> cloudCol = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsCloudCol], 0));
    StructuredBuffer<float4> tris = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsTris], 0));
    bool direct, deterministic;
    Reservoir r = rsInitial(table, rp, cloudPos, cloudCol, tris, sc, b, position, geometricNormal, rng, direct, diffuse, specular, deterministic);
    if (!direct && r.W > 0.0)
    {
        LightEval e = rsEvalLight(cloudPos, cloudCol, tris, rp.cloudCount, r.light, r.uv, position);
        evalDirectSplit(b, e.L, e.Li * r.W, diffuse, specular);
    }
    diffuse = min(diffuse, rp.misc.z);
    specular = min(specular, rp.misc.z);
}
