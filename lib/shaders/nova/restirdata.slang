// nova/restirdata: ReSTIR DI (PLAN 12.12 P9) shared pieces. The light set (a cloud of point lights and the triangles of emissive meshes), the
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

// Slots of the table of heap indices (uint32) the passes read their buffers through (lib/nova/render/restir.ts).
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
static const uint kRsGeomB = 10;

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
    float3 samplePoint;
};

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
        e.samplePoint = pr.xyz;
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
        e.samplePoint = x;
        e.jacobian = 0.5 * cl;
        e.Li = b.rgb * (saturate(dot(n, -e.L)) * rangeWindow(e.dist, a.w) / d2);
    }
    return e;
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

/// Position, normal and roughness of a pixel in four words; the last word is non-zero for every real surface (0: no surface).
uint4 rsPackGeom(float3 position, float3 normal, float roughness)
{
    uint2 o = uint2(saturate(rsOctEncode(normal)) * 4095.0 + 0.5);
    uint r = uint(saturate(roughness) * 127.0 + 0.5);
    return uint4(asuint(position.x), asuint(position.y), asuint(position.z), o.x | (o.y << 12) | (r << 24) | 0x80000000u);
}

struct Geom
{
    bool valid;
    float3 position;
    float3 normal;
    float roughness;
};

Geom rsUnpackGeom(uint4 g)
{
    Geom o;
    o.valid = g.w != 0u;
    o.position = float3(asfloat(g.x), asfloat(g.y), asfloat(g.z));
    o.normal = rsOctDecode(float2(g.w & 4095u, (g.w >> 12) & 4095u) / 4095.0);
    o.roughness = float((g.w >> 24) & 127u) / 127.0;
    return o;
}
