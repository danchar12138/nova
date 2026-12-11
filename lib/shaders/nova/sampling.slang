// nova/sampling: random numbers and sampling helpers shared by the ray tracers and the screen space reflections.
import nova.common;
import nova.pbr;

// ---- random numbers ----------------------------------------------------------------------------------------------------
struct Rng
{
    uint state;
};

uint pcgHash(uint v)
{
    uint s = v * 747796405u + 2891336453u;
    uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

float nextFloat(inout Rng r)
{
    r.state = pcgHash(r.state);
    return float(r.state >> 8) * (1.0 / 16777216.0);
}

Rng makeRng(uint2 pixel, uint sampleIndex)
{
    Rng r;
    r.state = pcgHash(pixel.x + pcgHash(pixel.y + pcgHash(sampleIndex + 0x9e3779b9u)));
    return r;
}

// ---- sampling helpers -------------------------------------------------------------------------------------------------
void orthonormalBasis(float3 n, out float3 t, out float3 b)
{
    float s = n.z >= 0.0 ? 1.0 : -1.0;
    float a = -1.0 / (s + n.z);
    float c = n.x * n.y * a;
    t = float3(1.0 + s * n.x * n.x * a, s * c, -s * n.x);
    b = float3(c, s + n.y * n.y * a, -n.y);
}

float3 cosineHemisphere(float2 u)
{
    float r = sqrt(u.x);
    float phi = 2.0 * kPi * u.y;
    return float3(r * cos(phi), r * sin(phi), sqrt(max(0.0, 1.0 - u.x)));
}

// Inverse Henyey-Greenstein CDF without division by g near isotropy. u is uniform on [-1, 1].
float sampleHenyeyGreensteinCosine(float g, float u)
{
    float k = 1.0 + g * u;
    return clamp((2.0 * u + g * (3.0 + u * u) + g * g * (2.0 * u + g * (u * u - 1.0))) / (2.0 * k * k), -1.0, 1.0);
}

// Heitz 2018: samples a visible GGX normal for the (tangent space) view vector `ve`.
float3 sampleGgxVndf(float3 ve, float alpha, float2 u)
{
    float3 vh = normalize(float3(alpha * ve.x, alpha * ve.y, ve.z));
    float lensq = vh.x * vh.x + vh.y * vh.y;
    float3 t1 = lensq > 0.0 ? float3(-vh.y, vh.x, 0.0) * rsqrt(lensq) : float3(1.0, 0.0, 0.0);
    float3 t2 = cross(vh, t1);
    float r = sqrt(u.x);
    float phi = 2.0 * kPi * u.y;
    float a = r * cos(phi);
    float b = r * sin(phi);
    float s = 0.5 * (1.0 + vh.z);
    b = (1.0 - s) * sqrt(max(0.0, 1.0 - a * a)) + s * b;
    float3 nh = a * t1 + b * t2 + sqrt(max(0.0, 1.0 - a * a - b * b)) * vh;
    return normalize(float3(alpha * nh.x, alpha * nh.y, max(0.0, nh.z)));
}

float smithG1(float nov, float alpha)
{
    float a2 = alpha * alpha;
    return 2.0 * nov / (nov + sqrt(a2 + (1.0 - a2) * nov * nov));
}
