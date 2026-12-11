// Bounded homogeneous medium used by the offline integrator. The first four rows come from fog.ts.
import nova.common;
import nova.pbr;
import nova.sampling;

struct ReferenceFog
{
    float4 row0;
    float4 row1;
    float4 row2;
    float4 colorDensity; // RGB single-scattering albedo, w extinction in inverse metres
    float anisotropy;
    float sunScale;
    float ambientScale;
};

float2 referenceFogInterval(ReferenceFog fog, float3 origin, float3 dir, float distance)
{
    float3 o = float3(dot(fog.row0, float4(origin, 1)), dot(fog.row1, float4(origin, 1)), dot(fog.row2, float4(origin, 1)));
    float3 d = float3(dot(fog.row0.xyz, dir), dot(fog.row1.xyz, dir), dot(fog.row2.xyz, dir));
    float first = 0.0, last = distance;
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

float referenceFogTransmittance(ReferenceFog fog, float3 origin, float3 dir, float distance)
{
    float2 interval = referenceFogInterval(fog, origin, dir, distance);
    return exp(-fog.colorDensity.w * (interval.y - interval.x));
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
    float u = 2.0 * nextFloat(rng) - 1.0;
    float k = 1.0 + g * u;
    // Inverse HG CDF, expanded to avoid cancellation and division by g near isotropy.
    float cosTheta = clamp((2.0 * u + g * (3.0 + u * u) + g * g * (2.0 * u + g * (u * u - 1.0))) / (2.0 * k * k), -1.0, 1.0);
    float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
    float phi = 2.0 * kPi * nextFloat(rng);
    float3 tangent, bitangent;
    orthonormalBasis(axis, tangent, bitangent);
    return tangent * (sinTheta * cos(phi)) + bitangent * (sinTheta * sin(phi)) + axis * cosTheta;
}
