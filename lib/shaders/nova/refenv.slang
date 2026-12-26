// High-resolution environment transport for the offline reference integrator.
import nova.common;
import nova.envlight;
import nova.sampling;

struct ReferenceEnvironment
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<StructuredBuffer<float>> cdf;
    uint2 size;
};

float refEnvCellSolidAngle(uint y, uint height, uint width)
{
    float theta0 = kEnvPi * float(y) / float(height);
    float theta1 = kEnvPi * float(y + 1u) / float(height);
    return (2.0 * kEnvPi / float(width)) * (cos(theta0) - cos(theta1));
}

float refEnvCellProbability(ReferenceEnvironment r, uint x, uint y)
{
    StructuredBuffer<float> cdf = r.cdf;
    float rowP = cdf[y + 1u] - cdf[y];
    uint offset = r.size.y + 1u + y * (r.size.x + 1u);
    float columnP = cdf[offset + x + 1u] - cdf[offset + x];
    return rowP * columnP;
}

float refEnvPdf(ReferenceEnvironment r, EnvData e, float3 direction)
{
    if (e.present == 0u || r.size.x == 0u || r.size.y == 0u) return 0.0;
    float2 uv = envDirToUv(direction, e.rotation);
    // The HDR texture repeats in longitude. Rotation can move the UV outside [0, 1).
    uint x = min(uint(frac(uv.x) * float(r.size.x)), r.size.x - 1u);
    uint y = min(uint(saturate(uv.y) * float(r.size.y)), r.size.y - 1u);
    return refEnvCellProbability(r, x, y) / max(refEnvCellSolidAngle(y, r.size.y, r.size.x), 1e-12);
}

float3 refEnvRadiance(ReferenceEnvironment r, EnvData e, float3 direction)
{
    if (e.present == 0u) return 0.0;
    float2 uv = envDirToUv(direction, e.rotation);
    return r.source.SampleLevel(samplerState(e.samp), uv, 0).rgb * e.intensity;
}

bool refEnvSample(ReferenceEnvironment r, EnvData e, inout Rng rng, out float3 direction, out float3 radiance, out float pdf)
{
    direction = float3(0, 1, 0);
    radiance = 0.0;
    pdf = 0.0;
    if (e.present == 0u || r.size.x == 0u || r.size.y == 0u) return false;
    StructuredBuffer<float> cdf = r.cdf;
    float uRow = nextFloat(rng);
    uint lo = 0u, hi = r.size.y;
    while (hi - lo > 1u)
    {
        uint mid = (lo + hi) >> 1u;
        if (cdf[mid] <= uRow) lo = mid; else hi = mid;
    }
    uint y = lo;
    float row0 = cdf[y], row1 = cdf[y + 1u];
    float rowP = row1 - row0;
    if (rowP <= 0.0) return false;
    float uColumn = nextFloat(rng);
    float conditional = (uRow - row0) / rowP;
    uint offset = r.size.y + 1u + y * (r.size.x + 1u);
    lo = 0u; hi = r.size.x;
    while (hi - lo > 1u)
    {
        uint mid = (lo + hi) >> 1u;
        if (cdf[offset + mid] <= conditional) lo = mid; else hi = mid;
    }
    uint x = lo;
    float column0 = cdf[offset + x], column1 = cdf[offset + x + 1u];
    float columnP = column1 - column0;
    if (columnP <= 0.0) return false;
    float phi = 2.0 * kEnvPi * ((float(x) + uColumn) / float(r.size.x) - 0.5);
    float theta0 = kEnvPi * float(y) / float(r.size.y);
    float theta1 = kEnvPi * float(y + 1u) / float(r.size.y);
    float cosTheta = lerp(cos(theta0), cos(theta1), nextFloat(rng));
    float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
    float3 rawDirection = float3(sin(phi) * sinTheta, cosTheta, -cos(phi) * sinTheta);
    float cs = cos(e.rotation), sn = sin(e.rotation);
    direction = normalize(float3(cs * rawDirection.x - sn * rawDirection.z, rawDirection.y,
                                 sn * rawDirection.x + cs * rawDirection.z));
    pdf = rowP * columnP / max(refEnvCellSolidAngle(y, r.size.y, r.size.x), 1e-12);
    radiance = refEnvRadiance(r, e, direction);
    return pdf > 0.0 && all(isfinite(radiance));
}

float refEnvPowerHeuristic(float a, float b)
{
    float scale = max(a, b);
    if (scale <= 0.0) return 0.0;
    a /= scale; b /= scale;
    return a * a / (a * a + b * b);
}
