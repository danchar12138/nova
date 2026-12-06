// nova/pbr: the OpenPBR-subset BSDF used by the built-in pipeline: Lambert diffuse + GGX specular (height-correlated Smith),
// metalness workflow, optional clear coat, multiple-scattering energy compensation from a precomputed DFG table.
// All quantities are linear, units follow PLAN 4.5 (lux, candela, nit).
import nova.common;

static const float kPi = 3.14159265358979;
static const float kMinRoughness = 0.045;

struct Surface
{
    float3 baseColor;
    float metalness;
    float roughness;      // perceptual
    float3 normal;        // shading normal, world space, unit
    float3 geometricNormal;
    float occlusion;
    float3 emission;
    float coatWeight;
    float coatRoughness;
    float ior;
    float opacity;
};

struct BsdfInputs
{
    float3 n;
    float3 v;
    float nov;
    float alpha;          // roughness^2
    float3 f0;
    float3 diffuse;       // diffuse albedo
    float3 energy;        // multi-scatter specular scale (>= 1)
    float3 fmsEms;        // multi-scatter energy added to the IBL specular
    float3 dfg;           // (A, B, Ess) from the DFG table: F0 * A + B = single scatter albedo
};

float D_GGX(float noh, float alpha)
{
    float a2 = alpha * alpha;
    float d = noh * noh * (a2 - 1.0) + 1.0;
    return a2 / (kPi * d * d);
}

float V_SmithGGXCorrelated(float nov, float nol, float alpha)
{
    float a2 = alpha * alpha;
    float gv = nol * sqrt(nov * nov * (1.0 - a2) + a2);
    float gl = nov * sqrt(nol * nol * (1.0 - a2) + a2);
    return 0.5 / max(gv + gl, 1e-5);
}

float3 F_Schlick(float3 f0, float voh)
{
    float f = pow(1.0 - saturate(voh), 5.0);
    return f0 + (1.0 - f0) * f;
}

float3 dielectricF0(float ior, float specularWeight)
{
    float r = (ior - 1.0) / (ior + 1.0);
    return float3(r * r * specularWeight);
}

// DFG table: x = n.v, y = perceptual roughness; returns (A, B) with A + B = directional albedo for F0 = F90 = 1.
float2 sampleDfg(Texture2D<float4> dfgTable, SamplerState s, float nov, float roughness)
{
    return dfgTable.SampleLevel(s, float2(saturate(nov), saturate(roughness)), 0).xy;
}

BsdfInputs makeBsdf(Surface s, float3 v, Texture2D<float4> dfgTable, SamplerState dfgSampler)
{
    BsdfInputs b;
    b.n = s.normal;
    b.v = v;
    b.nov = max(dot(b.n, v), 1e-4);
    float roughness = max(s.roughness, kMinRoughness);
    b.alpha = roughness * roughness;
    float3 dielectric = dielectricF0(s.ior, 1.0);
    b.f0 = lerp(dielectric, s.baseColor, s.metalness);
    b.diffuse = s.baseColor * (1.0 - s.metalness);
    float2 ab = sampleDfg(dfgTable, dfgSampler, b.nov, roughness);
    float ess = ab.x + ab.y;
    b.dfg = float3(ab, ess);
    float3 fssEss = b.f0 * ab.x + ab.y;
    float ems = 1.0 - ess;
    float3 favg = b.f0 + (1.0 - b.f0) / 21.0;
    float3 fms = fssEss * favg / (1.0 - ems * favg);
    b.fmsEms = fms * ems;
    b.energy = 1.0 + b.f0 * (1.0 / max(ess, 1e-3) - 1.0);
    // Diffuse keeps what specular does not take (single + multiple scattering).
    b.diffuse *= (1.0 - fssEss - b.fmsEms);
    return b;
}

// Radiance leaving the surface toward `v` for light of incident radiance-weighted illuminance `lightColor` (lux-like:
// irradiance on a surface facing the light) arriving from direction `l`.
float3 evalDirect(BsdfInputs b, float3 l, float3 lightColor)
{
    float nol = saturate(dot(b.n, l));
    if (nol <= 0.0)
        return float3(0, 0, 0);
    float3 h = normalize(b.v + l);
    float noh = saturate(dot(b.n, h));
    float voh = saturate(dot(b.v, h));
    float d = D_GGX(noh, b.alpha);
    float vis = V_SmithGGXCorrelated(b.nov, nol, b.alpha);
    float3 f = F_Schlick(b.f0, voh);
    float3 specular = d * vis * f * b.energy;
    float3 diffuse = b.diffuse / kPi;
    return (diffuse + specular) * lightColor * nol;
}

// The two lobes of evalDirect separately (hybrid renderer: the diffuse and specular signals are denoised apart).
void evalDirectSplit(BsdfInputs b, float3 l, float3 lightColor, out float3 diffuse, out float3 specular)
{
    diffuse = float3(0, 0, 0);
    specular = float3(0, 0, 0);
    float nol = saturate(dot(b.n, l));
    if (nol <= 0.0)
        return;
    float3 h = normalize(b.v + l);
    float noh = saturate(dot(b.n, h));
    float voh = saturate(dot(b.v, h));
    float d = D_GGX(noh, b.alpha);
    float vis = V_SmithGGXCorrelated(b.nov, nol, b.alpha);
    float3 f = F_Schlick(b.f0, voh);
    specular = d * vis * f * b.energy * lightColor * nol;
    diffuse = b.diffuse / kPi * lightColor * nol;
}

// Clear coat: a second GGX lobe on top (fixed IOR 1.5 F0 = 0.04) attenuating the base.
float3 evalCoatDirect(float3 n, float3 v, float3 l, float3 lightColor, float coatRoughness, float weight, out float attenuation)
{
    float nol = saturate(dot(n, l));
    float3 h = normalize(v + l);
    float alpha = max(coatRoughness, kMinRoughness);
    alpha *= alpha;
    float noh = saturate(dot(n, h));
    float nov = max(dot(n, v), 1e-4);
    float f = 0.04 + 0.96 * pow(1.0 - saturate(dot(v, h)), 5.0);
    attenuation = 1.0 - weight * f;
    return weight * D_GGX(noh, alpha) * V_SmithGGXCorrelated(nov, nol, alpha) * f * lightColor * nol;
}

// Smooth falloff window used for lights with a finite range (Karis).
float rangeWindow(float dist, float range)
{
    if (range <= 0.0)
        return 1.0;
    float r = saturate(1.0 - pow(dist / range, 4.0));
    return r * r;
}
