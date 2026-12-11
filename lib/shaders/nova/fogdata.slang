// nova/fogdata: layout and helpers of the volumetric fog (lib/nova/render/fog.ts). The volume is a grid in the camera frustum (froxels):
// x, y cover the screen, z slices the view depth exponentially from `near` to `far`.
import nova.common;

struct FogParams
{
    float4 medium;     // x = density at the base height (1/m), y = height falloff (1/m), z = base height (m), w = Henyey-Greenstein anisotropy g
    float4 albedo;     // rgb = single scattering albedo of the global fog, w = ambient light scale
    float4 range;      // x = near (m), y = far (m), z = number of local volumes, w = sun light scale
    float4 jitter;     // xyz = sample offset inside the voxel (0..1), w = weight of the new sample (1 = ignore the history)
    float4 view;       // xy = focal scale of the projection, z = 1: fog covers the sky, w = unused
    float4 size;       // xyz = froxel grid size, w = unused
    float4 rt;         // x = flags (float; bit 0: ray traced sun visibility, bit 1: ray traced local light shadows, bit 2: light extinction through the global fog), y = shadow ray budget per froxel and frame, z = reference march steps, w = reference frame count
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
    float4 shape;          // x = 0 box, 1 ellipsoid; y = edge softness (fraction of the half extent)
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

float fogSliceDepth(FogParams f, float w)
{
    return f.range.x * pow(f.range.y / f.range.x, w);
}

float fogDepthToSlice(FogParams f, float depth)
{
    return log(max(depth, f.range.x) / f.range.x) / log(f.range.y / f.range.x);
}

// View space ray (z = -1) of the uv (0..1, y down).
float3 fogViewRay(float2 uv, float2 focal)
{
    return float3((uv.x * 2.0 - 1.0) / focal.x, (1.0 - uv.y * 2.0) / focal.y, -1.0);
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
float fogMediumAt(FogParams fp, StructuredBuffer<FogVolumeData> volumes, float3 world, out float3 sigmaS)
{
    float dens = fogHeightDensity(fp.medium.x, fp.medium.y, world.y - fp.medium.z);
    sigmaS = dens * fp.albedo.rgb;
    float sigmaT = dens;
    uint volumeCount = uint(fp.range.z + 0.5);
    for (uint i = 0; i < volumeCount; i++)
    {
        FogVolumeData v = volumes[i];
        float weight = fogLocalWeight(v, fogLocalPoint(v, world));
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

/// Transmittance of the global fog from `world` toward the sun (infinitely far along `sunDir`).
float fogSunTransmittance(FogParams fp, float3 world, float3 sunDir)
{
    if ((uint(fp.rt.x + 0.5) & kFogExtinction) == 0u)
        return 1.0;
    return exp(-fogOpticalDepth(fp, world, world + sunDir * 1e5));
}

/// Light scattered toward the viewer (direction `V`: from the camera to the point) from a local light: color x attenuation x phase x transmittance
/// toward the light, without its visibility. `toLight` and `dist` describe the way to the light's center.
float3 fogLocalLight(FogParams fp, LightData l, float3 world, float3 V, float g, out float3 toLight, out float dist)
{
    toLight = l.direction;   // directional: toward the light
    dist = 1e5;
    float atten = 1.0;
    if (l.type != 2)
    {
        float3 d3 = l.position - world;
        float dist2 = max(dot(d3, d3), 1e-4);
        dist = sqrt(dist2);
        toLight = d3 / dist;
        atten = fogRangeWindow(dist, l.range) / dist2;
        if (l.type == 1)
            atten *= smoothstep(l.spotCosOuter, l.spotCosInner, dot(-toLight, l.direction));
    }
    if (atten <= 0.0)
        return float3(0, 0, 0);
    float3 c = l.color * atten * hgPhase(g, dot(toLight, V));
    if (l.type != 2 && (uint(fp.rt.x + 0.5) & kFogExtinction) != 0u)
        c *= exp(-fogOpticalDepth(fp, world, l.position));
    return c;
}
