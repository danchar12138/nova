// Local and height fog for the offline integrator. The same transforms and density profiles are used by fogdata.
import nova.common;
import nova.fogdata;
import nova.pbr;
import nova.sampling;
#ifdef NOVA_REFERENCE_HEIGHT_FOG
import nova.refheightfog;
#endif

struct ReferenceFog
{
    DescriptorHandle<StructuredBuffer<float4>> data;
    uint count;
    float anisotropy;
    float sunScale;
    float ambientScale;
#ifdef NOVA_REFERENCE_HEIGHT_FOG
    float3 height; // base extinction (1/m), height falloff (1/m), base height (m)
    float3 heightAlbedo;
#endif
};

ReferenceFog loadReferenceFog(DescriptorHandle<StructuredBuffer<float4>> data)
{
    ReferenceFog fog;
    fog.data = data;
    float4 header = data[0];
    fog.count = uint(header.x);
    fog.anisotropy = header.y;
    fog.sunScale = header.z;
    fog.ambientScale = header.w;
#ifdef NOVA_REFERENCE_HEIGHT_FOG
    fog.height = data[1].xyz;
    fog.heightAlbedo = data[2].rgb;
#endif
    return fog;
}

FogVolumeData referenceFogVolume(ReferenceFog fog, uint index)
{
    return fogVolumeRecord(fog.data, 3u + 5u * index);
}

bool referenceFogUniform(FogVolumeData v)
{
#ifdef NOVA_FOG_GRID
    return v.shape.y == 0.0 && v.shape.z == 0.0;
#else
    return v.shape.y == 0.0;
#endif
}

float referenceFogWeight(ReferenceFog fog, FogVolumeData v, float3 q)
{
#ifdef NOVA_FOG_GRID
    return fogGridWeight(fog.data, v, q);
#else
    return fogLocalWeight(v, q);
#endif
}

float3 referenceFogLocalDirection(FogVolumeData v, float3 dir)
{
    return float3(dot(v.row0.xyz, dir), dot(v.row1.xyz, dir), dot(v.row2.xyz, dir));
}

float2 referenceFogInterval(FogVolumeData v, float3 o, float3 d, float distance)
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

float referenceFogExponential(inout Rng rng, float sigma)
{
    return -log(1.0 - max(nextFloat(rng), 1.0 / 16777216.0)) / sigma;
}

// Independent Poisson processes superpose to the sum of the extinctions, even in overlaps. The winner's albedo
// therefore weights the path by scattering / extinction without averaging material colors by volume or order.
float referenceFogFlight(ReferenceFog fog, float3 origin, float3 dir, float limit, inout Rng rng, out float3 albedo)
{
    float nearest = limit;
    albedo = 0.0;
#ifdef NOVA_REFERENCE_HEIGHT_FOG
    if (any(fog.heightAlbedo > 0.0))
    {
        nearest = referenceHeightFlight(fog.height, origin.y, dir.y, limit, referenceFogExponential(rng, 1.0));
        albedo = fog.heightAlbedo;
    }
#endif
    for (uint i = 0; i < fog.count; ++i)
    {
        FogVolumeData v = referenceFogVolume(fog, i);
        if (!any(v.colorDensity.rgb > 0.0) || v.colorDensity.w == 0.0)
            continue;  // purely absorbing volumes are integrated separately on the traveled segment
        float3 o = fogLocalPoint(v, origin), d = referenceFogLocalDirection(v, dir);
        float2 interval = referenceFogInterval(v, o, d, nearest);
        float length = interval.y - interval.x;
        if (length <= 0.0)
            continue;
        float3 entry = o + d * interval.x;
        float t = referenceFogExponential(rng, v.colorDensity.w);
        while (t < length)
        {
            if (referenceFogUniform(v) || nextFloat(rng) < referenceFogWeight(fog, v, entry + d * t))
            {
                nearest = interval.x + t;
                albedo = v.colorDensity.rgb;
                break;
            }
            t += referenceFogExponential(rng, v.colorDensity.w);
        }
    }
    return nearest;
}

// Homogeneous volumes have exact Beer-Lambert transmittance. For soft profiles, ratio tracking on each
// bounded interval estimates exp(-integral sigma) without a march step size or sampling outside the medium.
float referenceFogTransmittance(ReferenceFog fog, float3 origin, float3 dir, float distance, bool onlyAbsorbers, inout Rng rng)
{
    float transmittance = 1.0;
#ifdef NOVA_REFERENCE_HEIGHT_FOG
    if (!onlyAbsorbers || !any(fog.heightAlbedo > 0.0))
        transmittance = exp(-referenceHeightDepth(fog.height, origin.y, dir.y, distance));
#endif
    for (uint i = 0; i < fog.count; ++i)
    {
        FogVolumeData v = referenceFogVolume(fog, i);
        if (v.colorDensity.w == 0.0 || (onlyAbsorbers && any(v.colorDensity.rgb > 0.0)))
            continue;
        float3 o = fogLocalPoint(v, origin), d = referenceFogLocalDirection(v, dir);
        float2 interval = referenceFogInterval(v, o, d, distance);
        float length = interval.y - interval.x;
        if (length <= 0.0)
            continue;
        if (referenceFogUniform(v))
            transmittance *= exp(-v.colorDensity.w * length);
        else
        {
            float3 entry = o + d * interval.x;
            float t = referenceFogExponential(rng, v.colorDensity.w);
            while (t < length && transmittance > 0.0)
            {
                transmittance *= 1.0 - referenceFogWeight(fog, v, entry + d * t);
                t += referenceFogExponential(rng, v.colorDensity.w);
            }
        }
        if (transmittance == 0.0)
            break;
    }
    return transmittance;
}

float referenceFogPhase(float g, float cosine)
{
    float a = abs(g);
    float oneMinusA = 1.0 - a;
    float d = oneMinusA * oneMinusA + 2.0 * a * (1.0 - clamp(sign(g) * cosine, -1.0, 1.0));
    return (1.0 - g * g) / (4.0 * kPi * d * sqrt(d));
}

float3 referenceFogScatter(float g, float3 axis, inout Rng rng)
{
    float cosTheta = sampleHenyeyGreensteinCosine(g, 2.0 * nextFloat(rng) - 1.0);
    float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
    float phi = 2.0 * kPi * nextFloat(rng);
    float3 tangent, bitangent;
    orthonormalBasis(axis, tangent, bitangent);
    return tangent * (sinTheta * cos(phi)) + bitangent * (sinTheta * sin(phi)) + axis * cosTheta;
}
