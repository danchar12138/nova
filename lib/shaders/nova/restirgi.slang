// nova/restirgi: ReSTIR GI (Q2, ADR 0028) shared pieces. Reference: Ouyang et al. 2021, "ReSTIR GI: Path Resampling for Real-Time Path Tracing".
// The resolve pass traces one cosine weighted bounce per pixel (hybrid: a ray whose hit is shaded with direct light and the radiance cache; pt: a
// whole path) and writes it as an initial reservoir: the *sample* is the hit point xs, its normal ns and the radiance L that arrives from there.
// The temporal and spatial passes resample these reservoirs between neighbouring pixels and frames. A sample made at one pixel is reused at
// another by re-evaluating the target function p^ = lum(L) cos(theta) at the new receiver (theta: angle to the receiver's normal) and carrying the
// Jacobian of the change of receiver, |J| = (cos(phi_to) / d_to^2) / (cos(phi_from) / d_from^2) (phi: angle at the hit point's normal, d: distance
// to the hit point). Visibility of a reused sample is traced (a ray to xs); the unbiased normalisation Z counts only the candidates for which the chosen
// sample is visible and above the horizon. A sample that escapes to the sky stores its direction in xs (flag kGiSky) and has J = 1.
import nova.common;

static const uint kGiValid = 1u;
static const uint kGiSky = 2u;

/// A reservoir: the chosen sample, its contribution weight W (the estimate of irradiance / pi is L cos / pi * W) and the number of candidates M it stands for.
struct GiReservoir
{
    float3 xs;
    float3 ns;
    float3 L;
    float W;
    float M;
    uint flags;
};

/// The receiver side of a pixel: the surface point and its shading normal; `init` and `scale` are the initial radiance estimate that the resolve pass
/// already added to the lighting and the factor (albedo, occlusion, exposure) it was multiplied with.
struct GiGeo
{
    float3 pos;
    float3 n;
    float3 init;
    float3 scale;
    uint valid;
};

GiReservoir giEmpty()
{
    GiReservoir r;
    r.xs = float3(0, 0, 0);
    r.ns = float3(0, 0, 1);
    r.L = float3(0, 0, 0);
    r.W = 0.0;
    r.M = 0.0;
    r.flags = 0u;
    return r;
}

uint giPackOct(float3 n)
{
    n /= max(abs(n.x) + abs(n.y) + abs(n.z), 1e-6);
    float2 e = n.xy;
    if (n.z < 0.0)
        e = (1.0 - abs(e.yx)) * float2(e.x >= 0.0 ? 1.0 : -1.0, e.y >= 0.0 ? 1.0 : -1.0);
    uint2 q = uint2(clamp(e * 0.5 + 0.5, 0.0, 1.0) * 65535.0 + 0.5);
    return q.x | (q.y << 16);
}

float3 giUnpackOct(uint v)
{
    float2 e = float2(float(v & 0xffffu), float(v >> 16)) * (1.0 / 65535.0) * 2.0 - 1.0;
    return octDecode(e);
}

uint giPackHalf2(float a, float b) { return f32tof16(a) | (f32tof16(b) << 16); }
float2 giUnpackHalf2(uint v) { return float2(f16tof32(v & 0xffffu), f16tof32(v >> 16)); }

GiReservoir giLoad(RWStructuredBuffer<uint4> buf, uint index)
{
    uint4 a = buf[index * 2u], b = buf[index * 2u + 1u];
    GiReservoir r;
    r.xs = asfloat(a.xyz);
    r.W = asfloat(a.w);
    float2 lr = giUnpackHalf2(b.x), lb = giUnpackHalf2(b.y);
    r.L = float3(lr.x, lr.y, lb.x);
    r.M = lb.y;
    r.ns = giUnpackOct(b.z);
    r.flags = b.w;
    return r;
}

void giStore(RWStructuredBuffer<uint4> buf, uint index, GiReservoir r)
{
    buf[index * 2u] = uint4(asuint(r.xs), asuint(r.W));
    buf[index * 2u + 1u] = uint4(giPackHalf2(r.L.x, r.L.y), giPackHalf2(r.L.z, r.M), giPackOct(r.ns), r.flags);
}

GiGeo giLoadGeo(RWStructuredBuffer<uint4> buf, uint index)
{
    uint4 a = buf[index * 2u], b = buf[index * 2u + 1u];
    GiGeo g;
    g.pos = asfloat(a.xyz);
    g.n = giUnpackOct(a.w);
    float2 i0 = giUnpackHalf2(b.x), i1 = giUnpackHalf2(b.y), i2 = giUnpackHalf2(b.z);
    g.init = float3(i0.x, i0.y, i1.x);
    g.scale = float3(i1.y, i2.x, i2.y);
    g.valid = b.w;
    return g;
}

void giStoreGeo(RWStructuredBuffer<uint4> buf, uint index, GiGeo g)
{
    buf[index * 2u] = uint4(asuint(g.pos), giPackOct(g.n));
    buf[index * 2u + 1u] = uint4(giPackHalf2(g.init.x, g.init.y), giPackHalf2(g.init.z, g.scale.x), giPackHalf2(g.scale.y, g.scale.z), g.valid);
}

/// Direction from the receiver `xq` to the sample and the distance to it (1e30 for a sky sample).
float giDirection(GiReservoir r, float3 xq, out float3 dir)
{
    if ((r.flags & kGiSky) != 0u)
    {
        dir = r.xs;
        return 1e30;
    }
    float3 d = r.xs - xq;
    float dist = max(length(d), 1e-4);
    dir = d / dist;
    return dist;
}

/// Target function at a receiver with normal `nq` seen from direction `dir` (0 below the horizon).
float giTarget(GiReservoir r, float3 dir, float3 nq)
{
    return luminance(r.L) * max(dot(nq, dir), 0.0);
}

/// Jacobian of reusing a sample made at `xFrom` at the receiver `xTo` (solid angle at the receiver per solid angle at the origin).
float giJacobian(GiReservoir r, float3 xFrom, float3 xTo)
{
    if ((r.flags & kGiSky) != 0u)
        return 1.0;
    float3 df = xFrom - r.xs, dt = xTo - r.xs;
    float d2f = max(dot(df, df), 1e-8), d2t = max(dot(dt, dt), 1e-8);
    float cf = abs(dot(r.ns, df)) * rsqrt(d2f), ct = abs(dot(r.ns, dt)) * rsqrt(d2t);
    return (ct * d2f) / max(cf * d2t, 1e-6);
}
