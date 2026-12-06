// nova/ptcore (PLAN 12.13 P10): the path sampling shared by the reference path tracer (pathtrace.slang) and the real-time path tracer
// (the resolve pass in mode=pt): lobe selection, GGX VNDF + cosine mixture sampling of the nova/pbr BSDF, the throughput update, next event
// estimation for the sun and the local lights (directLight) and Russian roulette. One implementation, two drivers: the reference accumulates
// thousands of paths per pixel from the camera, the real-time tracer starts one path per lobe at the surface the visibility buffer shows.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;

/// Samples the next direction at a surface (view vector `v`) from the mixture of the specular and the diffuse lobe and returns the path
/// throughput factor f * cos / pdf. False when the sample is unusable (below the surface).
bool ptSampleBsdf(BsdfInputs b, SurfaceHit h, float3 v, inout Rng rng, out float3 l, out float3 weight)
{
    l = float3(0, 0, 1);
    weight = float3(0, 0, 0);
    // Lobe selection: specular with probability proportional to its albedo.
    float3 specAlbedo = b.f0 * b.dfg.x + b.dfg.y + b.fmsEms;
    float wSpec = luminance(specAlbedo);
    float wDiff = luminance(b.diffuse);
    float pSpec = wDiff < 1e-4 ? 1.0 : clamp(wSpec / (wSpec + wDiff), 0.05, 0.95);
    float3 tn, tb;
    orthonormalBasis(h.s.normal, tn, tb);
    float u0 = nextFloat(rng);
    float2 u = float2(nextFloat(rng), nextFloat(rng));
    if (u0 < pSpec)
    {
        float3 ve = float3(dot(v, tn), dot(v, tb), dot(v, h.s.normal));
        float3 hl = sampleGgxVndf(ve, b.alpha, u);
        float3 hw = tn * hl.x + tb * hl.y + h.s.normal * hl.z;
        l = reflect(-v, hw);
    }
    else
    {
        float3 c = cosineHemisphere(u);
        l = tn * c.x + tb * c.y + h.s.normal * c.z;
    }
    float nol = dot(h.s.normal, l);
    if (nol <= 1e-4 || dot(h.s.geometricNormal, l) <= 0.0)
        return false;
    float3 hv = normalize(v + l);
    float noh = saturate(dot(h.s.normal, hv));
    float voh = saturate(dot(v, hv));
    float dTerm = D_GGX(noh, b.alpha);
    float pdfSpec = smithG1(b.nov, b.alpha) * dTerm / (4.0 * b.nov);
    float pdfDiff = nol / kPi;
    float pdf = pSpec * pdfSpec + (1.0 - pSpec) * pdfDiff;
    float3 fSpec = dTerm * V_SmithGGXCorrelated(b.nov, nol, b.alpha) * F_Schlick(b.f0, voh) * b.energy;
    float3 f = b.diffuse / kPi + fSpec;
    weight = f * nol / max(pdf, 1e-6);
    return all(isfinite(weight));
}

/// Radiance arriving along the ray (origin, dir): emission, direct light at every hit and up to `maxBounces` further scattering events
/// (Russian roulette from the fourth). `cameraRay`: a ray that escapes at the first segment sees the background, not the sky light.
/// `firstHitT` is the length of the first segment (1e4 when it escapes).
float3 ptPath(RtScene sc, float3 origin, float3 dir, inout Rng rng, FrameData f, uint maxBounces, bool cameraRay, Texture2D<float4> dfgTable,
              SamplerState dfgSampler, out float firstHitT)
{
    float3 radiance = float3(0, 0, 0);
    float3 throughput = float3(1, 1, 1);
    firstHitT = 1e4;
    for (uint bounce = 0; bounce <= maxBounces; bounce++)
    {
        HitInfo hit;
        if (!traceClosest(sc, origin, dir, 1e30, rng, hit))
        {
            radiance += throughput * (bounce == 0 && cameraRay ? backgroundColor(sc, f, dir) : skyLight(sc, f, dir));
            break;
        }
        if (bounce == 0)
            firstHitT = hit.t;
        SurfaceHit h = shadeAt(sc, hit, dir);
        radiance += throughput * h.s.emission;
        if (h.unlit)
            break;

        float3 v = -dir;
        BsdfInputs b = makeBsdf(h.s, v, dfgTable, dfgSampler);
        // Direct light first (shadow rays), then the indirect bounce.
        radiance += throughput * directLight(sc, b, h, f, rng) * h.s.occlusion;
        if (bounce == maxBounces)
            break;

        float3 l, w;
        if (!ptSampleBsdf(b, h, v, rng, l, w))
            break;
        throughput *= w;
        origin = offsetOrigin(h.position, h.s.geometricNormal);
        dir = l;

        if (bounce >= 3)
        {
            float q = clamp(max(throughput.x, max(throughput.y, throughput.z)), 0.05, 0.95);
            if (nextFloat(rng) > q)
                break;
            throughput /= q;
        }
    }
    return radiance;
}

/// Fireflies of the real-time tracer: one sample is limited to a multiple of the sky's brightness.
float3 ptClampFireflies(float3 radiance, FrameData f)
{
    float lum = luminance(radiance);
    float cap = 40.0 * max(luminance(ambientRadiance(f, float3(0, 1, 0))) + 0.5, 0.1);
    return lum > cap ? radiance * (cap / lum) : radiance;
}

/// Real-time diffuse lobe: the radiance along one cosine weighted path (the estimate of irradiance / pi the lighting multiplies with the
/// diffuse albedo). rgb = radiance, a = 1 when valid; `hitDistance` is the first segment (1e4 for the sky). `bounces` counts the scattering
/// events after the first hit.
float4 ptDiffuse(RtScene sc, float3 position, float3 geometricNormal, float3 normal, uint2 pixel, FrameData f, Texture2D<float4> dfg, SamplerState samp,
                 uint bounces, out float hitDistance)
{
    hitDistance = 1e4;
    Rng rng = makeRng(pixel, f.frameIndex * 23u + 11u);
    float3 tn, tb;
    orthonormalBasis(normal, tn, tb);
    float3 c = cosineHemisphere(float2(nextFloat(rng), nextFloat(rng)));
    float3 dir = tn * c.x + tb * c.y + normal * c.z;
    if (dot(dir, geometricNormal) <= 0.0)
        return float4(0, 0, 0, 0);
    float3 radiance = ptPath(sc, offsetOrigin(position, geometricNormal), dir, rng, f, bounces, false, dfg, samp, hitDistance);
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    return float4(ptClampFireflies(radiance, f), 1.0);
}

/// Real-time specular lobe: the radiance along one path that starts with a GGX visible normal sample (a mirror ray for smooth surfaces).
float4 ptSpecular(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, uint2 pixel, FrameData f,
                  Texture2D<float4> dfg, SamplerState samp, uint bounces, out float hitDistance)
{
    hitDistance = 1e4;
    Rng rng = makeRng(pixel, f.frameIndex);
    float3 dir = reflect(-viewDir, normal);
    if (roughness > 0.04)
    {
        float3 tn, tb;
        orthonormalBasis(normal, tn, tb);
        float3 ve = float3(dot(viewDir, tn), dot(viewDir, tb), dot(viewDir, normal));
        float3 hl = sampleGgxVndf(ve, roughness * roughness, float2(nextFloat(rng), nextFloat(rng)));
        dir = reflect(-viewDir, tn * hl.x + tb * hl.y + normal * hl.z);
    }
    if (dot(dir, geometricNormal) <= 0.0)
        return float4(0, 0, 0, 0);
    float3 radiance = ptPath(sc, offsetOrigin(position, geometricNormal), dir, rng, f, bounces, false, dfg, samp, hitDistance);
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    return float4(ptClampFireflies(radiance, f), 1.0);
}
