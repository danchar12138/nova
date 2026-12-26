// nova/fogdata: layout and helpers of the volumetric fog (lib/nova/render/fog.ts). The volume is a grid in the camera frustum (froxels):
// x, y cover the screen, z slices the view depth exponentially from `near` to `far`.
import nova.common;
import nova.sampling;

struct FogParams
{
    float4 medium;     // x = density at the base height (1/m), y = height falloff (1/m), z = base height (m), w = Henyey-Greenstein anisotropy g
    float4 albedo;     // rgb = single scattering albedo of the global fog, w = ambient light scale
    float4 range;      // x = near (m), y = far (m), z = number of local volumes, w = sun light scale
    float4 jitter;     // xyz = sample offset inside the voxel (0..1), w = weight of the new sample (1 = ignore the history)
    float4 view;       // xy = focal scale of the projection, z = 1: fog covers the sky, w = unused
    float4 size;       // xyz = froxel grid size, w = samples per nonuniform light segment
    float4 rt;         // x = flags (float; bit 0: ray traced sun visibility, bit 1: ray traced local light shadows, bit 2: light extinction through the fog), y = shadow ray budget per froxel and frame, z = reference march steps, w = reference frame count
    float4 projection; // xy unjittered shift in NDC, z orthographic span, w orthographic near plane (m)
};
static const uint kFogRtSun = 1u;
static const uint kFogRtLocal = 2u;
static const uint kFogExtinction = 4u;

struct FogVolumeData
{
    float4 row0;           // world -> unit space (the volume is the cube or sphere of radius 1): x = dot(row0, float4(p, 1))
    float4 row1;
    float4 row2;
    float4 colorDensity;   // rgb = scattering color (albedo), w = extinction (1/m)
    float4 shape;          // x = 0 box, 1 ellipsoid; y = edge softness; z = optional grid offset in float4s
};

float3 fogLocalPoint(FogVolumeData v, float3 world)
{
    return float3(dot(v.row0, float4(world, 1)), dot(v.row1, float4(world, 1)), dot(v.row2, float4(world, 1)));
}

float fogLocalWeight(FogVolumeData v, float3 q)
{
    float d = v.shape.x < 0.5 ? max(abs(q.x), max(abs(q.y), abs(q.z))) : length(q);
    if (!(d <= 1.0))
        return 0.0;
    return v.shape.y > 0.0 ? 1.0 - smoothstep(1.0 - v.shape.y, 1.0, d) : 1.0;
}

FogVolumeData fogVolumeRecord(StructuredBuffer<float4> data, uint i)
{
    FogVolumeData v;
    v.row0 = data[i];
    v.row1 = data[i + 1u];
    v.row2 = data[i + 2u];
    v.colorDensity = data[i + 3u];
    v.shape = data[i + 4u];
    return v;
}

#ifdef NOVA_FOG_GRID
float fogGridCell(StructuredBuffer<float4> data, uint base, uint index)
{
    float4 row = data[base + (index >> 2u)];
    return row[index & 3u];
}

float fogGridWeight(StructuredBuffer<float4> data, FogVolumeData v, float3 q)
{
    float weight = fogLocalWeight(v, q);
    if (weight == 0.0 || v.shape.z == 0.0) return weight;
    uint header = uint(v.shape.z), base = header + 1u;
    uint3 size = uint3(data[header].xyz);
    float3 pos = clamp((q * 0.5 + 0.5) * float3(size) - 0.5, 0.0, float3(size - 1u));
    uint3 a = uint3(pos), b = min(a + 1u, size - 1u);
    float3 f = pos - float3(a);
    uint z0 = a.z * size.y, z1 = b.z * size.y;
    uint r00 = (z0 + a.y) * size.x, r01 = (z0 + b.y) * size.x;
    uint r10 = (z1 + a.y) * size.x, r11 = (z1 + b.y) * size.x;
    float c00 = lerp(fogGridCell(data, base, r00 + a.x), fogGridCell(data, base, r00 + b.x), f.x);
    float c01 = lerp(fogGridCell(data, base, r01 + a.x), fogGridCell(data, base, r01 + b.x), f.x);
    float c10 = lerp(fogGridCell(data, base, r10 + a.x), fogGridCell(data, base, r10 + b.x), f.x);
    float c11 = lerp(fogGridCell(data, base, r11 + a.x), fogGridCell(data, base, r11 + b.x), f.x);
    return weight * saturate(lerp(lerp(c00, c01, f.y), lerp(c10, c11, f.y), f.z));
}
#endif

bool fogVolumeUniform(FogVolumeData v)
{
#ifdef NOVA_FOG_GRID
    return v.shape.y == 0.0 && v.shape.z == 0.0;
#else
    return v.shape.y == 0.0;
#endif
}

float fogVolumeWeight(StructuredBuffer<float4> data, FogVolumeData v, float3 q)
{
#ifdef NOVA_FOG_GRID
    return fogGridWeight(data, v, q);
#else
    return fogLocalWeight(v, q);
#endif
}

float3 fogVolumeLocalDirection(FogVolumeData v, float3 dir)
{
    return float3(dot(v.row0.xyz, dir), dot(v.row1.xyz, dir), dot(v.row2.xyz, dir));
}

float2 fogVolumeInterval(FogVolumeData v, float3 o, float3 d, float distance)
{
    float first = 0.0, last = distance;
    if (v.shape.x >= 0.5)
    {
        float inverseSpeed = 1.0 / length(d);
        float3 axis = d * inverseSpeed;
        float mid = -dot(o, axis);
        float3 nearest = o + axis * mid;
        float radius2 = 1.0 - dot(nearest, nearest);
        if (radius2 <= 0.0)
            return float2(0, 0);
        float radius = sqrt(radius2);
        first = max(0.0, (mid - radius) * inverseSpeed);
        last = min(distance, (mid + radius) * inverseSpeed);
        return float2(first, max(first, last));
    }
    for (int axis = 0; axis < 3; ++axis)
    {
        if (abs(d[axis]) < 1e-12)
        {
            if (abs(o[axis]) > 1.0)
                return float2(0, 0);
            continue;
        }
        float a = (-1.0 - o[axis]) / d[axis];
        float b = (1.0 - o[axis]) / d[axis];
        first = max(first, min(a, b));
        last = min(last, max(a, b));
    }
    return float2(first, max(first, last));
}

float fogSliceDepth(FogParams f, float w)
{
    return f.range.x * pow(f.range.y / f.range.x, w);
}

float fogDepthToSlice(FogParams f, float depth)
{
    return log(max(depth, f.range.x) / f.range.x) / log(f.range.y / f.range.x);
}

// View-space position at axial depth t is origin + t * ray. The table is unjittered like prevViewProj.
float3 fogViewRay(float2 uv, FogParams fp)
{
#ifdef NOVA_FOG_ORTHOGRAPHIC
    return float3(0, 0, -1);
#else
    float2 ndc = float2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    return float3((ndc + fp.projection.xy) / fp.view.xy, -1.0);
#endif
}

float3 fogViewOrigin(float2 uv, FogParams fp)
{
#ifdef NOVA_FOG_ORTHOGRAPHIC
    float2 ndc = float2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    return float3((ndc + fp.projection.xy) / fp.view.xy, 0.0);
#else
    return float3(0, 0, 0);
#endif
}

static const float kFogPi = 3.14159265358979;

float hgPhase(float g, float c)
{
    float g2 = g * g;
    return (1.0 - g2) / (4.0 * kFogPi * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5));
}

float fogRangeWindow(float dist, float range)
{
    if (range <= 0.0)
        return 1.0;
    float r = saturate(1.0 - pow(dist / range, 4.0));
    return r * r;
}

float fogHeightDensity(float baseDensity, float falloff, float relativeHeight)
{
    return baseDensity * exp(-falloff * max(relativeHeight, 0.0));
}

/// Extinction (1/m) of the global height fog and of the local volumes at `world`; `sigmaS` is the scattering coefficient (rgb, 1/m).
float fogMediumAt(FogParams fp, StructuredBuffer<float4> volumes, float3 world, out float3 sigmaS)
{
    float dens = fogHeightDensity(fp.medium.x, fp.medium.y, world.y - fp.medium.z);
    sigmaS = dens * fp.albedo.rgb;
    float sigmaT = dens;
    uint volumeCount = uint(fp.range.z + 0.5);
    for (uint i = 0; i < volumeCount; i++)
    {
        FogVolumeData v = fogVolumeRecord(volumes, 5u * i);
        float weight = fogVolumeWeight(volumes, v, fogLocalPoint(v, world));
        if (weight > 0.0)
        {
            float e = v.colorDensity.w * weight;
            sigmaT += e;
            sigmaS += e * v.colorDensity.rgb;
        }
    }
    return sigmaT;
}

float fogPieceExp(float k, float h1, float h2, float len)
{
    float d = h2 - h1;
    if (abs(k * d) < 1e-4)
        return len * exp(-k * h1);
    return len * (exp(-k * h1) - exp(-k * h2)) / (k * d);
}

/// Optical depth of the global height fog along the segment a -> b (closed form; the local volumes are not included).
float fogOpticalDepth(FogParams fp, float3 a, float3 b)
{
    float len = length(b - a);
    if (len < 1e-4 || fp.medium.x <= 0.0)
        return 0.0;
    float k = max(fp.medium.y, 1e-5);
    float ha = a.y - fp.medium.z, hb = b.y - fp.medium.z;
    float tau;
    if (ha >= 0.0 && hb >= 0.0)
        tau = fogPieceExp(k, ha, hb, len);
    else if (ha < 0.0 && hb < 0.0)
        tau = len;
    else
    {
        float s0 = ha / (ha - hb);   // fraction of the segment above (or below) the base height at its start
        if (ha >= 0.0)
            tau = fogPieceExp(k, ha, 0.0, len * s0) + len * (1.0 - s0);
        else
            tau = len * s0 + fogPieceExp(k, 0.0, hb, len * (1.0 - s0));
    }
    return tau * fp.medium.x;
}

// For local media, integrate only inside each intersected region. Marching the entire segment would miss
// small volumes between a light and the receiver, especially on sun rays. Overlaps add in optical depth.
float fogIncidentTransmittance(FogParams fp, StructuredBuffer<float4> volumes, float3 world, float3 dir, float distance, bool directional)
{
    if ((uint(fp.rt.x + 0.5) & kFogExtinction) == 0u || distance <= 0.0) return 1.0;
    float tau = fogOpticalDepth(fp, world, world + dir * (directional ? 1e5 : distance));
#ifdef NOVA_FOG_LOCAL_EXTINCTION
    uint count = uint(fp.range.z + 0.5);
    for (uint i = 0; i < count; i++)
    {
        FogVolumeData v = fogVolumeRecord(volumes, 5u * i);
        float3 o = fogLocalPoint(v, world), d = fogVolumeLocalDirection(v, dir);
        float2 interval = fogVolumeInterval(v, o, d, distance);
        float len = interval.y - interval.x;
        if (len <= 0.0) continue;
        float weight = 1.0;
        if (!fogVolumeUniform(v))
        {
            uint steps = uint(fp.size.w);
            float3 start = o + d * interval.x, step = d * (len / float(steps));
            weight = 0.0;
            for (uint j = 0; j < steps; j++)
                weight += fogVolumeWeight(volumes, v, start + (float(j) + 0.5) * step);
            weight /= float(steps);
        }
        tau += len * v.colorDensity.w * weight;
    }
#endif
    return exp(-tau);
}

// Radiance integrates over solid angle, not inverse square distance to a point.
// For a rectangle enclosing the normal projection, split at that projection so
// all corner terms add, including arbitrarily close to the emitting surface.
float fogCorner(float x, float y, float h)
{
    return atan2(x * y, h * length(float3(x, y, h)));
}

float fogRectAngle(LightData l, float3 delta)
{
    float h = -dot(delta, l.direction);
    if ((l.flags & 1u) != 0u) h = abs(h);
    if (h <= 0.0 || l.halfWidth <= 0.0 || l.halfHeight <= 0.0) return 0.0;
    float2 center = abs(float2(dot(delta, l.right), dot(delta, l.up)));
    float2 extent = float2(l.halfWidth, l.halfHeight);
    float2 lo = center - extent, hi = center + extent;
    if (all(lo <= 0.0))
        return fogCorner(hi.x, hi.y, h) + fogCorner(-lo.x, hi.y, h)
             + fogCorner(hi.x, -lo.y, h) + fogCorner(-lo.x, -lo.y, h);

    // Outside: integrate two spherical triangles to avoid subtracting nearly
    // equal corner angles for distant and grazing lights. Both determinants
    // equal the area of the rectangle times its perpendicular distance.
    float3 a = float3(lo, h), b = float3(hi.x, lo.y, h), c = float3(hi, h), d = float3(lo.x, hi.y, h);
    float A = length(a), B = length(b), C = length(c), D = length(d);
    float det = 4.0 * extent.x * extent.y * h;
    float ac = A * C + dot(a, c);
    return 2.0 * (atan2(det, ac * B + dot(a, b) * C + dot(b, c) * A)
                + atan2(det, ac * D + dot(a, d) * C + dot(d, c) * A));
}

// Sample the apparent horizontal angle, then the sine of elevation. The
// product of the two intervals is the inverse density in solid angle.
// A narrow scattering peak can miss almost all emitter samples. In that
// case mix in a phase draw and evaluate BOTH densities on the same ray.
float3 fogRectSample(FogParams fp, StructuredBuffer<float4> volumes, LightData l, float3 world, float3 V, float g,
                     bool mixPhase, inout Rng rng, out float3 dir, out float dist)
{
    dir = 0.0;
    dist = 0.0;
    float3 delta = l.position - world;
    float signedH = -dot(delta, l.direction);
    if (signedH <= 0.0 && (l.flags & 1u) == 0u) return 0.0;
    float h = abs(signedH);
    if (h == 0.0 || l.halfWidth <= 0.0 || l.halfHeight <= 0.0) return 0.0;
    float2 center = float2(dot(delta, l.right), dot(delta, l.up));
    float2 halfSize = float2(l.halfWidth, l.halfHeight);
    float2 outside = abs(center) - halfSize;
    bool swapAxes = outside.y > outside.x;
    if (swapAxes) { center = center.yx; halfSize = halfSize.yx; }
    float2 lo = center - halfSize, hi = center + halfSize;
    float3 d = delta;
    float3 axis = g < 0.0 ? -V : V;
    float axial = dot(delta, axis);
    float radius2 = dot(halfSize, halfSize), spread = 1.0 - abs(g);
    float3 lateral = delta - axis * axial;
    bool mixture = mixPhase && abs(g) > 0.5 && axial > 0.0 && dot(lateral, lateral) <= radius2
                && radius2 > spread * spread * dot(delta, delta);
    bool fromPhase = false;
    if (mixture) fromPhase = nextFloat(rng) < 0.5;
    if (fromPhase)
    {
        float c = sampleHenyeyGreensteinCosine(g, 2.0 * nextFloat(rng) - 1.0);
        float phi = 2.0 * kFogPi * nextFloat(rng);
        float3 t, bt;
        orthonormalBasis(V, t, bt);
        float3 wi = c * V + sqrt(max(0.0, 1.0 - c * c)) * (cos(phi) * t + sin(phi) * bt);
        float facing = -dot(wi, l.direction);
        if (facing * signedH <= 0.0) return 0.0;
        d = wi * (signedH / facing);
        float2 xy = float2(dot(d, l.right), dot(d, l.up));
        if (any(abs((swapAxes ? xy.yx : xy) - center) > halfSize)) return 0.0;
    }
    float weight;
    if (max(outside.x, outside.y) > max(halfSize.x, halfSize.y) || h > 4.0 * max(halfSize.x, halfSize.y))
    {
        // For a small angular footprint use uniform area to avoid loss of
        // precision in the difference between the angular endpoints.
        if (!fromPhase)
            d = delta + l.right * ((nextFloat(rng) * 2.0 - 1.0) * l.halfWidth)
                      + l.up * ((nextFloat(rng) * 2.0 - 1.0) * l.halfHeight);
        weight = 4.0 * l.halfWidth * l.halfHeight * h / (dot(d, d) * length(d));
    }
    else
    {
        float a = atan2(lo.x, h), b = atan2(hi.x, h);
        float x = dot(d, swapAxes ? l.up : l.right);
        if (!fromPhase) x = clamp(h * tan(lerp(a, b, nextFloat(rng))), lo.x, hi.x);
        float r2 = h * h + x * x;
        float s0 = lo.y * rsqrt(r2 + lo.y * lo.y), s1 = hi.y * rsqrt(r2 + hi.y * hi.y);
        if (!fromPhase)
        {
            float s = lerp(s0, s1, nextFloat(rng));
            float y = clamp(s * sqrt(r2 / max(1.0 - s * s, 1e-15)), lo.y, hi.y);
            d = -signedH * l.direction + l.right * (swapAxes ? y : x) + l.up * (swapAxes ? x : y);
        }
        weight = (b - a) * (s1 - s0);
    }
    dist = length(d);
    dir = d / dist;
    float ratio = weight * hgPhase(g, dot(dir, V));
    if (mixture) ratio = 2.0 * ratio / (1.0 + ratio);
    return l.color * ratio * fogIncidentTransmittance(fp, volumes, world, dir, dist, false);
}

/// Non-rectangular lights, excluding visibility. V points from the camera to the scattering point.
float3 fogLocalLight(FogParams fp, StructuredBuffer<float4> volumes, LightData l, float3 world, float3 V, float g, out float3 toLight, out float dist)
{
    toLight = l.direction;   // directional: toward the light
    dist = 1e30;
    float atten = 1.0;
    if (l.type != 2)
    {
        float3 d3 = l.position - world;
        float dist2 = max(dot(d3, d3), 1e-4);
        dist = length(d3);
        toLight = dist > 0.0 ? d3 / dist : float3(0, 0, 0);
        atten = fogRangeWindow(dist, l.range) / dist2;
        if (l.type == 1)
            atten *= smoothstep(l.spotCosOuter, l.spotCosInner, dot(-toLight, l.direction));
    }
    if (atten <= 0.0)
        return float3(0, 0, 0);
    float3 c = l.color * atten * hgPhase(g, dot(toLight, V));
    return c * fogIncidentTransmittance(fp, volumes, world, toLight, dist, l.type == 2);
}
