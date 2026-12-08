// nova/ptcore (PLAN 12.13 P10, 12.14 P11): the path sampling shared by the reference path tracer (pathtrace.slang) and the real-time path tracer
// (the resolve pass in mode=pt): lobe selection (base specular, coat, diffuse with the fuzz), GGX visible normal sampling (anisotropic), the throughput
// update, transmission through dielectric interfaces with Beer-Lambert absorption, the random walk of the subsurface scattering, next event estimation
// for the sun and the local lights (directLight) and Russian roulette. One implementation, two drivers: the reference accumulates thousands of paths
// per pixel from the camera, the real-time tracer starts one path per lobe at the surface the visibility buffer shows.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.rcache;

/// Heitz 2018 (anisotropic form): samples a visible GGX normal for the tangent space view vector `ve` with the roughness `ax`, `ay` along x and y.
float3 ptSampleVndfAniso(float3 ve, float ax, float ay, float2 u)
{
    float3 vh = normalize(float3(ax * ve.x, ay * ve.y, ve.z));
    float lensq = vh.x * vh.x + vh.y * vh.y;
    float3 t1 = lensq > 0.0 ? float3(-vh.y, vh.x, 0.0) * rsqrt(lensq) : float3(1.0, 0.0, 0.0);
    float3 t2 = cross(vh, t1);
    float r = sqrt(u.x);
    float phi = 2.0 * kPi * u.y;
    float a = r * cos(phi);
    float c = r * sin(phi);
    float sv = 0.5 * (1.0 + vh.z);
    c = (1.0 - sv) * sqrt(max(0.0, 1.0 - a * a)) + sv * c;
    float3 nh = a * t1 + c * t2 + sqrt(max(0.0, 1.0 - a * a - c * c)) * vh;
    return normalize(float3(ax * nh.x, ay * nh.y, max(0.0, nh.z)));
}

float smithG1Aniso(float3 ve, float ax, float ay)
{
    return 2.0 * ve.z / (ve.z + sqrt(ax * ax * ve.x * ve.x + ay * ay * ve.y * ve.y + ve.z * ve.z));
}

/// Samples the next direction at a surface (view vector `v`) from the mixture of the base specular lobe, the coat lobe and the diffuse lobe (with the
/// fuzz) and returns the path throughput factor f * cos / pdf. A share `pSss` of the diffuse samples is not drawn here: `sssEvent` is set instead and
/// the caller walks the path through the material (`b.diffuse` already excludes that share). False when the sample is unusable.
bool ptSampleBsdf(BsdfInputs b, SurfaceHit h, float3 v, float pSss, inout Rng rng, out float3 l, out float3 weight, out bool sssEvent, out float pDiffuse)
{
    l = float3(0, 0, 1);
    weight = float3(0, 0, 0);
    sssEvent = false;
    // Lobe selection: proportional to the albedo of each lobe.
    float wSpec = luminance(b.specAlbedo + b.fmsEms);
    float wCoat = b.coatAlbedo;
    float wDiff = luminance(b.diffuse) + luminance(b.sheenAlbedo) + (pSss > 0.0 ? pSss * luminance(b.diffuseEnergy) : 0.0);
    if (b.model == kModelHair)
    {
        wSpec = 0.0;
        wCoat = 0.0;
        wDiff = 1.0;
    }
    float wSum = max(wSpec + wCoat + wDiff, 1e-4);
    float pSpec = wSpec > 0.0 ? clamp(wSpec / wSum, 0.05, 0.95) : 0.0;
    float pCoat = wCoat > 0.0 ? clamp(wCoat / wSum, 0.05, 0.9) : 0.0;
    float pDiff = wDiff > 0.0 ? max(1.0 - pSpec - pCoat, 0.05) : 0.0;
    float norm = max(pSpec + pCoat + pDiff, 1e-4);
    pSpec /= norm;
    pCoat /= norm;
    pDiff /= norm;
    pDiffuse = pDiff;
    bool aniso = b.alphaX != b.alphaY;
    float3 tn, tb;
    if (aniso)
    {
        tn = b.tangent;
        tb = b.bitangent;
    }
    else
        orthonormalBasis(h.s.normal, tn, tb);
    float u0 = nextFloat(rng);
    float2 u = float2(nextFloat(rng), nextFloat(rng));
    if (u0 < pSpec)
    {
        float3 ve = float3(dot(v, tn), dot(v, tb), dot(v, h.s.normal));
        float3 hl = ptSampleVndfAniso(ve, b.alphaX, b.alphaY, u);
        float3 hw = tn * hl.x + tb * hl.y + h.s.normal * hl.z;
        l = reflect(-v, hw);
    }
    else if (u0 < pSpec + pCoat)
    {
        float3 ct, cb;
        orthonormalBasis(h.s.normal, ct, cb);
        float3 ve = float3(dot(v, ct), dot(v, cb), dot(v, h.s.normal));
        float3 hl = sampleGgxVndf(ve, b.coatAlpha, u);
        float3 hw = ct * hl.x + cb * hl.y + h.s.normal * hl.z;
        l = reflect(-v, hw);
    }
    else
    {
        // The subsurface share of the diffuse lobe goes through the material (decided by the caller).
        if (nextFloat(rng) < pSss)
        {
            sssEvent = true;
            return false;
        }
        float3 c = cosineHemisphere(u);
        float3 ct, cb;
        orthonormalBasis(h.s.normal, ct, cb);
        l = ct * c.x + cb * c.y + h.s.normal * c.z;
    }
    float nol = dot(h.s.normal, l);
    if (nol <= 1e-4 || dot(h.s.geometricNormal, l) <= 0.0)
        return false;
    float3 hv = normalize(v + l);
    float noh = saturate(dot(h.s.normal, hv));
    float pdf = pDiff * (1.0 - pSss) * nol / kPi;
    if (pSpec > 0.0)
    {
        float dTerm;
        float g1;
        if (aniso)
        {
            float3 ve = float3(dot(v, tn), dot(v, tb), b.nov);
            dTerm = D_GGX_Aniso(noh, dot(tn, hv), dot(tb, hv), b.alphaX, b.alphaY);
            g1 = smithG1Aniso(ve, b.alphaX, b.alphaY);
        }
        else
        {
            dTerm = D_GGX(noh, b.alpha);
            g1 = smithG1(b.nov, b.alpha);
        }
        pdf += pSpec * g1 * dTerm / (4.0 * b.nov);
    }
    if (pCoat > 0.0)
        pdf += pCoat * smithG1(b.nov, b.coatAlpha) * D_GGX(noh, b.coatAlpha) / (4.0 * b.nov);
    float3 d, sp;
    evalLobes(b, l, d, sp);
    weight = (d + sp) / max(pdf, 1e-6);
    return all(isfinite(weight));
}

/// Fresnel reflectance of a dielectric interface for the cosine of the incident angle `cosI`; eta = n_incident / n_transmitted.
float ptFresnelDielectric(float cosI, float eta)
{
    float sin2t = eta * eta * (1.0 - cosI * cosI);
    if (sin2t >= 1.0)
        return 1.0;
    float cosT = sqrt(1.0 - sin2t);
    float rs = (eta * cosI - cosT) / (eta * cosI + cosT);
    float rp = (cosI - eta * cosT) / (cosI + eta * cosT);
    return 0.5 * (rs * rs + rp * rp);
}

/// Smooth or rough dielectric interface of a transmissive surface: a microfacet normal is sampled (GGX visible normals) and the path reflects or
/// refracts there with the Fresnel probability. The radiance scale of the change of medium is part of the weight (n_i^2 / n_t^2).
bool ptSampleDielectric(BsdfInputs b, SurfaceHit h, float3 v, inout Rng rng, out float3 l, out float3 weight, out bool refracted)
{
    l = float3(0, 0, 1);
    weight = float3(0, 0, 0);
    refracted = false;
    float eta = h.fromInside ? h.s.ior : 1.0 / h.s.ior;   // n_i / n_t
    float3 tn, tb;
    orthonormalBasis(h.s.normal, tn, tb);
    float3 ve = float3(dot(v, tn), dot(v, tb), dot(v, h.s.normal));
    float3 hl = sampleGgxVndf(ve, b.alpha, float2(nextFloat(rng), nextFloat(rng)));
    float3 m = tn * hl.x + tb * hl.y + h.s.normal * hl.z;
    float cosVM = saturate(dot(v, m));
    float fr = ptFresnelDielectric(cosVM, eta);
    if (nextFloat(rng) < fr)
    {
        l = reflect(-v, m);
        if (dot(l, h.s.geometricNormal) <= 0.0 || dot(l, h.s.normal) <= 0.0)
            return false;
        float g1l = smithG1(dot(h.s.normal, l), b.alpha);
        weight = float3(1, 1, 1) * min(g1l, 1.0);
        return true;
    }
    float3 t = refract(-v, m, eta);
    if (dot(t, t) < 0.5 || dot(t, h.s.geometricNormal) >= 0.0 || dot(t, h.s.normal) >= 0.0)
        return false;
    l = normalize(t);
    float g1l = smithG1(-dot(h.s.normal, l), b.alpha);
    weight = float3(1, 1, 1) * min(g1l, 1.0) * eta * eta;
    refracted = true;
    return true;
}

float3 sq3(float3 x) { return x * x; }

/// Random walk of the subsurface scattering: the path enters the surface, scatters isotropically in the medium behind it (mean free path
/// `subsurfaceRadius`, scattering albedo `subsurfaceColor`) until it meets a surface again and leaves there. Returns the exit point and its outward
/// normal; `weight` is the albedo gathered along the walk.
bool ptSubsurfaceWalk(RtScene sc, SurfaceHit h, inout Rng rng, out float3 exitPosition, out float3 exitNormal, out float3 weight)
{
    exitPosition = h.position;
    exitNormal = h.s.geometricNormal;
    weight = float3(1, 1, 1);
    float sigmaT = 1.0 / max(h.s.subsurfaceRadius, 1e-4);
    // OpenPBR's subsurface color is the color of a thick medium (the multiple scattering albedo); the single scattering albedo that gives it
    // (Chiang et al. 2016, after van de Hulst).
    float3 rd = saturate(h.s.subsurfaceColor);
    float3 albedo = 1.0 - sq3(4.09712 + 4.20863 * rd - sqrt(9.59217 + 41.6808 * rd + 17.7126 * rd * rd));
    float3 origin = h.position - h.s.geometricNormal * min(1e-3, 0.02 / sigmaT);   // a small step in: the mean free path may be a few millimetres
    float3 inward = -h.s.geometricNormal;
    float3 tn, tb;
    orthonormalBasis(inward, tn, tb);
    float3 c = cosineHemisphere(float2(nextFloat(rng), nextFloat(rng)));
    float3 dir = tn * c.x + tb * c.y + inward * c.z;
    for (uint step = 0; step < 512; step++)
    {
        float t = -log(max(1.0 - nextFloat(rng), 1e-6)) / sigmaT;
        HitInfo hit;
        if (traceClosest(sc, origin, dir, t, rng, hit))
        {
            SurfaceHit hx = shadeAt(sc, hit, dir);
            exitPosition = hx.position;
            exitNormal = -hx.s.geometricNormal;   // shadeAt turns the normal toward the ray origin: the outside is the other way
            return true;
        }
        origin += dir * t;
        weight *= albedo;
        float3 iso = float3(nextFloat(rng), nextFloat(rng), nextFloat(rng));
        float cz = 1.0 - 2.0 * iso.x;
        float sz = sqrt(max(0.0, 1.0 - cz * cz));
        dir = float3(sz * cos(2.0 * kPi * iso.y), sz * sin(2.0 * kPi * iso.y), cz);
        // Russian roulette keeps the walks of bright media (albedo near 1, hundreds of scatters) unbiased and short.
        float maxWeight = max(weight.x, max(weight.y, weight.z));
        if (maxWeight < 0.1)
        {
            if (nextFloat(rng) > 0.5)
                return false;
            weight *= 2.0;
        }
    }
    return false;
}

/// Radiance arriving along the ray (origin, dir): emission, direct light at every hit and up to `maxBounces` further scattering events
/// (Russian roulette from the fourth). `cameraRay`: a ray that escapes at the first segment sees the background, not the sky light.
/// `firstHitT` is the length of the first segment (1e4 when it escapes).
float3 ptPathEx<C : IRcQuery>(RtScene sc, float3 origin, float3 dir, inout Rng rng, FrameData f, uint maxBounces, bool cameraRay, Texture2D<float4> dfgTable,
                              SamplerState dfgSampler, C rc, out float firstHitT, out float3 firstPosition, out float3 firstNormal, out bool firstSky)
{
    firstPosition = float3(0, 0, 0);
    firstNormal = float3(0, 0, 1);
    firstSky = false;
    float3 radiance = float3(0, 0, 0);
    float3 throughput = float3(1, 1, 1);
    firstHitT = 1e4;
    bool inMedium = false;
    float3 sigmaA = float3(0, 0, 0);
    for (uint bounce = 0; bounce <= maxBounces; bounce++)
    {
        HitInfo hit;
        if (!traceClosest(sc, origin, dir, 1e30, rng, hit))
        {
            radiance += throughput * (bounce == 0 && cameraRay ? backgroundColor(sc, f, dir) : skyLight(sc, f, dir));
            if (bounce == 0)
            {
                firstSky = true;
                firstPosition = dir;
            }
            break;
        }
        if (bounce == 0)
            firstHitT = hit.t;
        if (inMedium)
            throughput *= exp(-sigmaA * hit.t);   // Beer-Lambert absorption of the transmissive object the path travels through
        SurfaceHit h = shadeAt(sc, hit, dir);
        if (bounce == 0)
        {
            firstPosition = h.position;
            firstNormal = h.s.geometricNormal;
        }
        radiance += throughput * h.s.emission;
        if (h.unlit)
            break;

        float3 v = -dir;
        BsdfInputs bs = makeBsdf(h.s, v, dfgTable, dfgSampler);   // the BSDF the path scatters with
        BsdfInputs b = bs;                                         // the BSDF direct light sees: transmission and subsurface are paths, not lobes
        ptSurfaceLighting(b);
        float sss = saturate(h.s.subsurface);
        bs.sssWrap = float3(0, 0, 0);
        bs.diffuse = bs.diffuseFull * (1.0 - sss);
        // Direct light first (shadow rays), then the indirect bounce.
        radiance += throughput * directLight(sc, b, h, f, rng) * h.s.occlusion;
        if (bounce == maxBounces)
        {
            // The path ends here: the radiance cache supplies the light that would arrive from the rest of the path (nova/rcache).
            float3 cached;
            float3 gnc = dot(h.s.geometricNormal, dir) < 0.0 ? h.s.geometricNormal : -h.s.geometricNormal;
            if (rc.lookup(f, h.position, gnc, cached))
                radiance += throughput * bs.diffuse * cached * h.s.occlusion;
            break;
        }

        float3 l = float3(0, 0, 1), w = float3(1, 1, 1);
        bool transmitted = false;
        bool sssEvent = false;
        float3 exitPosition = float3(0, 0, 0), exitNormal = float3(0, 1, 0), walk = float3(1, 1, 1);
        float tw = saturate(h.s.transmission);
        if (tw > 0.0 && nextFloat(rng) < tw)
        {
            if (!ptSampleDielectric(bs, h, v, rng, l, w, transmitted))
                break;
            origin = offsetOrigin(h.position, transmitted ? -h.s.geometricNormal : h.s.geometricNormal);
        }
        else
        {
            float pDiffuse;
            if (!ptSampleBsdf(bs, h, v, sss, rng, l, w, sssEvent, pDiffuse))
            {
                if (!sssEvent)
                    break;
                // A subsurface event: walk through the material and leave at another point of the surface.
                if (!ptSubsurfaceWalk(sc, h, rng, exitPosition, exitNormal, walk))
                    break;
                w = bs.diffuseEnergy * walk / max(pDiffuse, 1e-3);
            }
            origin = offsetOrigin(h.position, h.s.geometricNormal);
        }
        throughput *= w;
        if (sssEvent)
        {
            // Light leaves the exit point diffusely: direct light there, then a cosine sampled bounce.
            SurfaceHit hx = h;
            hx.position = exitPosition;
            hx.s.geometricNormal = exitNormal;
            hx.s.normal = exitNormal;
            BsdfInputs bx = b;
            bx.n = exitNormal;
            bx.diffuse = float3(1, 1, 1);
            bx.sssWrap = float3(0, 0, 0);
            bx.model = kModelStandard;
            bx.coat = 0.0;
            bx.sheenColor = float3(0, 0, 0);
            bx.f0base = float3(0, 0, 0);
            bx.f90 = float3(0, 0, 0);
            bx.thinFilm = 0.0;
            radiance += throughput * directLight(sc, bx, hx, f, rng);
            float3 et, eb;
            orthonormalBasis(exitNormal, et, eb);
            float3 c = cosineHemisphere(float2(nextFloat(rng), nextFloat(rng)));
            dir = et * c.x + eb * c.y + exitNormal * c.z;
            origin = offsetOrigin(exitPosition, exitNormal);
        }
        else
            dir = l;
        if (transmitted)
        {
            if (h.fromInside)
                inMedium = false;
            else
            {
                inMedium = true;
                float depth = max(h.s.transmissionDepth, 0.0);
                sigmaA = depth > 0.0 ? -log(clamp(h.s.transmissionColor, float3(1e-3, 1e-3, 1e-3), float3(1, 1, 1))) / depth : float3(0, 0, 0);
            }
        }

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

float3 ptPath<C : IRcQuery>(RtScene sc, float3 origin, float3 dir, inout Rng rng, FrameData f, uint maxBounces, bool cameraRay, Texture2D<float4> dfgTable,
                            SamplerState dfgSampler, C rc, out float firstHitT)
{
    float3 fp, fn;
    bool fs;
    return ptPathEx(sc, origin, dir, rng, f, maxBounces, cameraRay, dfgTable, dfgSampler, rc, firstHitT, fp, fn, fs);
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
/// events after the first hit. For ReSTIR GI the first vertex is returned too (`sky` true: `hitPosition` is the ray direction).
float4 ptDiffuseSample<C : IRcQuery>(RtScene sc, float3 position, float3 geometricNormal, float3 normal, uint2 pixel, FrameData f, Texture2D<float4> dfg, SamplerState samp,
                                     uint bounces, C rc, out float hitDistance, out float3 hitPosition, out float3 hitNormal, out bool sky)
{
    hitDistance = 1e4;
    hitPosition = float3(0, 0, 0);
    hitNormal = float3(0, 0, 1);
    sky = false;
    Rng rng = makeRng(pixel, f.frameIndex * 23u + 11u);
    float3 tn, tb;
    orthonormalBasis(normal, tn, tb);
    float3 c = cosineHemisphere(float2(nextFloat(rng), nextFloat(rng)));
    float3 dir = tn * c.x + tb * c.y + normal * c.z;
    if (dot(dir, geometricNormal) <= 0.0)
        return float4(0, 0, 0, 0);
    float3 radiance = ptPathEx(sc, offsetOrigin(position, geometricNormal), dir, rng, f, bounces, false, dfg, samp, rc, hitDistance, hitPosition, hitNormal, sky);
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    return float4(ptClampFireflies(radiance, f), 1.0);
}

float4 ptDiffuse<C : IRcQuery>(RtScene sc, float3 position, float3 geometricNormal, float3 normal, uint2 pixel, FrameData f, Texture2D<float4> dfg, SamplerState samp,
                               uint bounces, C rc, out float hitDistance)
{
    float3 hp, hn;
    bool sky;
    return ptDiffuseSample(sc, position, geometricNormal, normal, pixel, f, dfg, samp, bounces, rc, hitDistance, hp, hn, sky);
}

/// Real-time specular lobe: the radiance along one path that starts with a GGX visible normal sample (a mirror ray for smooth surfaces).
float4 ptSpecular<C : IRcQuery>(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, uint2 pixel, FrameData f,
                                Texture2D<float4> dfg, SamplerState samp, uint bounces, C rc, out float hitDistance)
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
    float3 radiance = ptPath(sc, offsetOrigin(position, geometricNormal), dir, rng, f, bounces, false, dfg, samp, rc, hitDistance);
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    return float4(ptClampFireflies(radiance, f), 1.0);
}
