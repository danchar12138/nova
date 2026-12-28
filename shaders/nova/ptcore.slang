// nova/ptcore: the path sampling shared by the reference path tracer (pathtrace.slang) and the real-time path tracer
// (the resolve pass in mode=pt): lobe selection (base specular, coat, diffuse with the fuzz), GGX visible normal sampling (anisotropic), the throughput
// update, transmission through dielectric interfaces with Beer-Lambert absorption, the random walk of the subsurface scattering, next event estimation
// for the sun and the local lights (directLight) and Russian roulette. One implementation, two drivers: the reference accumulates thousands of paths
// per pixel from the camera, the real-time tracer starts one path per lobe at the surface the visibility buffer shows.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.rcache;
#ifdef NOVA_REFERENCE_FOG
import nova.refmedium;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
import nova.refatmosphere;
#endif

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

/// Samples a scattering direction of the hair fibre BSDF (nova/pbr, Chiang et al.): picks a lobe (R, TT, TRT, residual) by its attenuation, samples the
/// longitudinal angle from Mp and the azimuth from the trimmed logistic around the lobe's exit angle. `weight` = f / pdf (the fibre BSDF has no cosine).
bool hairSampleLobe(HairSetup hs, inout Rng rng, out float3 l, out float3 weight)
{
    l = float3(0, 0, 1);
    weight = float3(0, 0, 0);
    float lum[4];
    float sum = 0.0;
    for (int i = 0; i < 4; i++)
    {
        lum[i] = max(luminance(hs.ap[i]), 1e-6);
        sum += lum[i];
    }
    float pick = nextFloat(rng) * sum, acc = 0.0;
    int p = 3;
    for (int k = 0; k < 4; k++)
    {
        acc += lum[k];
        if (pick <= acc)
        {
            p = k;
            break;
        }
    }
    float sinP = hs.sinO, cosP = hs.cosO;
    if (p < 3)
        hairLobeTheta(hs, p, sinP, cosP);
    float v = hs.v[p];
    float u1 = nextFloat(rng), u2 = nextFloat(rng), u3 = nextFloat(rng);
    float cosTheta = 1.0 + v * log(max(u1, 1e-5) + (1.0 - u1) * exp(-2.0 / v));
    float sinTheta = sqrt(max(1.0 - cosTheta * cosTheta, 0.0));
    float sinI = -cosTheta * sinP + sinTheta * cos(2.0 * kPi * u2) * cosP;
    float cosI = sqrt(max(1.0 - sinI * sinI, 0.0));
    float dphi = p < 3 ? 2.0 * float(p) * hs.gammaT - 2.0 * hs.gammaO + float(p) * kPi + hairSampleTrimmedLogistic(u3, hs.s) : 2.0 * kPi * u3;
    float phiI = hs.phiO + dphi;
    l = hs.t * sinI + (hs.ey * cos(phiI) + hs.ez * sin(phiI)) * cosI;
    float pdf = 0.0;
    for (int q = 0; q < 3; q++)
    {
        float sq_, cq_;
        hairLobeTheta(hs, q, sq_, cq_);
        pdf += lum[q] / sum * hairMp(cosI, cq_, sinI, sq_, hs.v[q]) * hairNp(dphi, q, hs);
    }
    pdf += lum[3] / sum * hairMp(cosI, hs.cosO, sinI, hs.sinO, hs.v[3]) / (2.0 * kPi);
    if (pdf <= 1e-8)
        return false;
    weight = hairEval(hs, l) / pdf;
    return all(isfinite(weight));
}

float ptBsdfPdf(BsdfInputs b, SurfaceHit h, float3 v, float pSss, float3 l)
{
    if (isHairModel(b.model) || b.transmission > 0.0 || (dot(h.s.normal, l) <= 1e-4 && (b.coat <= 0.0 || dot(b.coatN, l) <= 1e-4)) || dot(h.s.geometricNormal, l) <= 0.0)
        return 0.0;
    float wSpec = luminance(b.specAlbedo + b.fmsEms);
    float wCoat = b.coatAlbedo;
    float wDiff = luminance(b.diffuse) + luminance(b.sheenAlbedo) + (pSss > 0.0 ? pSss * luminance(b.diffuseEnergy) : 0.0);
    float wSum = max(wSpec + wCoat + wDiff, 1e-4);
    float pSpec = wSpec > 0.0 ? clamp(wSpec / wSum, 0.05, 0.95) : 0.0;
    float pCoat = wCoat > 0.0 ? clamp(wCoat / wSum, 0.05, 0.9) : 0.0;
    float pDiff = wDiff > 0.0 ? max(1.0 - pSpec - pCoat, 0.05) : 0.0;
    float norm = max(pSpec + pCoat + pDiff, 1e-4);
    pSpec /= norm;
    pCoat /= norm;
    pDiff /= norm;
    bool aniso = b.alphaX != b.alphaY;
    float3 tn, tb;
    if (aniso) { tn = b.tangent; tb = b.bitangent; }
    else orthonormalBasis(h.s.normal, tn, tb);
    float3 hv = normalize(v + l);
    float noh = saturate(dot(h.s.normal, hv));
    float pdf = pDiff * (1.0 - pSss) * max(0.0, dot(h.s.normal, l)) / kPi;
    if (pSpec > 0.0)
    {
        float dTerm, g1;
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
        pdf += pCoat * smithG1(b.coatNov, b.coatAlpha) * D_GGX(saturate(dot(b.coatN, hv)), b.coatAlpha) / (4.0 * b.coatNov);
    return pdf;
}

#ifdef NOVA_REFERENCE_FOG
// The solar proposals supplement HG where direct light cannot see through the water.
// HG retains full support, including directions moved far by refraction.
struct PtFogSolarProposal
{
    float4 scene;  // xyz = axis, w = squared chord of the proposal cone
    float4 planet;
};

float ptFogSolarChord(float radius)
{
    float halfSine = sin(0.5 * max(0.012, 4.0 * radius));
    return 4.0 * halfSine * halfSine;
}

PtFogSolarProposal ptFogSolarProposal(RtScene sc, FrameData f, bool canContinue)
{
    PtFogSolarProposal proposal = {};
#ifdef NOVA_REFERENCE_REFRACTIVE_MEDIA
    if (canContinue && sc.fog.sunScale > 0.0)
    {
        if (f.sunRadiance.w > 0.0 && f.sunDirection.w <= 0.05)
            proposal.scene = float4(f.sunDirection.xyz, ptFogSolarChord(f.sunDirection.w));
#ifdef NOVA_REFERENCE_ATMOSPHERE
        float radius = 2.0 * asin(sqrt(0.5 * sc.air.reserved.x));
        if (any(sc.air.sunE.rgb > 0.0) && radius <= 0.05)
            proposal.planet = float4(sc.air.sun.xyz, ptFogSolarChord(radius));
#endif
    }
#endif
    return proposal;
}

float ptFogSolarPdf(float3 l, float4 cone)
{
    float3 delta = l - cone.xyz;
    return cone.w > 0.0 && dot(delta, delta) <= cone.w ? 1.0 / (kPi * cone.w) : 0.0;
}

float ptFogContinuationPdf(float phasePdf, float3 l, PtFogSolarProposal proposal)
{
#ifdef NOVA_REFERENCE_REFRACTIVE_MEDIA
    float count = float(proposal.scene.w > 0.0) + float(proposal.planet.w > 0.0);
    if (count > 0.0)
        return 0.5 * (phasePdf + (ptFogSolarPdf(l, proposal.scene) + ptFogSolarPdf(l, proposal.planet)) / count);
#endif
    return phasePdf;
}

float3 ptFogContinuation(float g, float3 axis, PtFogSolarProposal proposal, inout Rng rng, out float pathPdf, out float weight)
{
    float3 l;
#ifdef NOVA_REFERENCE_REFRACTIVE_MEDIA
    if ((proposal.scene.w > 0.0 || proposal.planet.w > 0.0) && nextFloat(rng) < 0.5)
    {
        float4 cone = proposal.scene;
        if (cone.w <= 0.0 || (proposal.planet.w > 0.0 && nextFloat(rng) < 0.5))
            cone = proposal.planet;
        float x = 0.5 * cone.w * nextFloat(rng);
        float sine = sqrt(x * (2.0 - x));
        float phi = 2.0 * kPi * nextFloat(rng);
        float3 t, b;
        orthonormalBasis(cone.xyz, t, b);
        l = normalize(cone.xyz * (1.0 - x) + sine * (t * cos(phi) + b * sin(phi)));
    }
    else
#endif
    {
        l = referenceFogScatter(g, axis, rng);
    }
    float phasePdf = referenceFogPhase(g, dot(axis, l));
    pathPdf = ptFogContinuationPdf(phasePdf, l, proposal);
    weight = phasePdf / pathPdf;
    return l;
}
#endif

#if defined(NOVA_REFERENCE_ENVIRONMENT) && !defined(NOVA_REFERENCE_ATMOSPHERE)
bool ptReferenceEnvironmentNeeEligible(RtScene sc, BsdfInputs b, SurfaceHit h)
{
    return !isHairModel(b.model) && b.transmission <= 0.0 && !(isCausticCasterSurface(h.s) && causticMapOn(sc));
}

float3 ptReferenceEnvironmentDirect(RtScene sc, BsdfInputs directBsdf, BsdfInputs sampleBsdf, SurfaceHit h, float3 v, float pSss,
                                    bool atLimit, bool freeBounce, inout Rng rng)
{
    if (!ptReferenceEnvironmentNeeEligible(sc, sampleBsdf, h))
        return 0.0;
    EnvData env = sc.env[0];
    float3 l, radiance;
    float lightPdf;
    if (!refEnvSample(sc.referenceEnvironment, env, rng, l, radiance, lightPdf))
        return 0.0;
    if (dot(l, h.s.geometricNormal) <= 0.0 || occluded(sc, directRayOrigin(h, false, false, l, false), l, 1e30, rng))
        return 0.0;
    bool canContinue = !atLimit || (freeBounce && dot(l, reflect(-v, h.s.normal)) > 0.99);
    float bsdfPdf = canContinue ? ptBsdfPdf(sampleBsdf, h, v, pSss, l) : 0.0;
    float mis = refEnvPowerHeuristic(lightPdf, bsdfPdf);
    DirectMedium surface = {};
    return evalRayDirect(sc, directBsdf, h, l, radiance, 1e30, rng, surface) * (mis / max(lightPdf, 1e-8));
}

#ifdef NOVA_REFERENCE_LEAVES
float ptLeafPdf(float reflectChance, float cosine)
{
    return (cosine >= 0.0 ? reflectChance : 1.0 - reflectChance) * abs(cosine) / kPi;
}

float3 ptReferenceEnvironmentLeaf(RtScene sc, BsdfInputs b, SurfaceHit h, float reflectChance, bool canContinue, inout Rng rng)
{
    float3 l, radiance;
    float lightPdf;
    if (!refEnvSample(sc.referenceEnvironment, sc.env[0], rng, l, radiance, lightPdf)
        || occluded(sc, directRayOrigin(h, false, true, l, false), l, 1e30, rng))
        return 0.0;
    float bsdfPdf = canContinue ? ptLeafPdf(reflectChance, dot(l, h.s.geometricNormal)) : 0.0;
    float mis = refEnvPowerHeuristic(lightPdf, bsdfPdf);
    DirectMedium surface = {};
    return evalRayDirect(sc, b, h, l, radiance, 1e30, rng, surface) * (mis / max(lightPdf, 1e-8));
}
#endif

float3 ptReferenceEnvironmentEscape(RtScene sc, float3 sky, float3 dir, float pathPdf, float scale)
{
    if (pathPdf > 0.0)
    {
        EnvData env = sc.env[0];
        float mis = refEnvPowerHeuristic(pathPdf, refEnvPdf(sc.referenceEnvironment, env, dir));
        sky -= refEnvRadiance(sc.referenceEnvironment, env, dir) * (scale * (1.0 - mis));
    }
    return sky;
}

#ifdef NOVA_REFERENCE_FOG
float3 ptReferenceEnvironmentScatter(RtScene sc, float3 origin, float3 axis, PtFogSolarProposal proposal, inout Rng rng)
{
    if (sc.fog.ambientScale <= 0.0)
        return 0.0;
    float3 l, radiance;
    float lightPdf;
    if (!refEnvSample(sc.referenceEnvironment, sc.env[0], rng, l, radiance, lightPdf) || occluded(sc, origin, l, 1e30, rng))
        return 0.0;
    float phasePdf = referenceFogPhase(sc.fog.anisotropy, dot(axis, l));
    float pathPdf = ptFogContinuationPdf(phasePdf, l, proposal);
    float mis = refEnvPowerHeuristic(lightPdf, pathPdf);
    float tr = referenceFogTransmittance(sc.fog, origin, l, 1e30, false, rng);
    return radiance * (sc.fog.ambientScale * tr * phasePdf * mis / max(lightPdf, 1e-8));
}
#endif
#endif

/// Samples the next direction at a surface (view vector `v`) from the mixture of the base specular lobe, the coat lobe and the diffuse lobe (with the
/// fuzz) and returns the path throughput factor f * cos / pdf. A share `pSss` of the diffuse samples is not drawn here: `sssEvent` is set instead and
/// the caller walks the path through the material (`b.diffuse` already excludes that share). False when the sample is unusable.
bool ptSampleBsdf(BsdfInputs b, SurfaceHit h, float3 v, float pSss, inout Rng rng, out float3 l, out float3 weight, out bool sssEvent, out float pDiffuse, out float sampledPdf)
{
    l = float3(0, 0, 1);
    weight = float3(0, 0, 0);
    sssEvent = false;
    sampledPdf = 0.0;
    if (isHairModel(b.model))
    {
        pDiffuse = 1.0;
        return hairSampleLobe(hairSetup(b), rng, l, weight);
    }
    // Lobe selection: proportional to the albedo of each lobe.
    float wSpec = luminance(b.specAlbedo + b.fmsEms);
    float wCoat = b.coatAlbedo;
    float wDiff = luminance(b.diffuse) + luminance(b.sheenAlbedo) + (pSss > 0.0 ? pSss * luminance(b.diffuseEnergy) : 0.0);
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
        orthonormalBasis(b.coatN, ct, cb);
        float3 ve = float3(dot(v, ct), dot(v, cb), dot(v, b.coatN));
        float3 hl = sampleGgxVndf(ve, b.coatAlpha, u);
        float3 hw = ct * hl.x + cb * hl.y + b.coatN * hl.z;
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
    if ((nol <= 1e-4 && (b.coat <= 0.0 || dot(b.coatN, l) <= 1e-4)) || dot(h.s.geometricNormal, l) <= 0.0)
        return false;
    float3 hv = normalize(v + l);
    float noh = saturate(dot(h.s.normal, hv));
    float pdf = pDiff * (1.0 - pSss) * max(0.0, nol) / kPi;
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
        pdf += pCoat * smithG1(b.coatNov, b.coatAlpha) * D_GGX(saturate(dot(b.coatN, hv)), b.coatAlpha) / (4.0 * b.coatNov);
    sampledPdf = pdf;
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

/// A surface this smooth (alpha = roughness^2, roughness 0.2) reflects and refracts in a near delta lobe: its bounces are "free" in ptPathEx.
static const float kPtSmoothAlpha = 0.04;
/// Free steps of a path per counted bounce (mirror on mirror chains, glass interfaces): the cap is `kPtFreeStepsPerBounce * maxBounces`.
static const uint kPtFreeStepsPerBounce = 3u;

// Reference resolves visibility with geometry and traced light paths. Material AO remains an
// approximation input of the playable variants and must not attenuate reference radiance twice.
float ptMaterialVisibility(Surface surface)
{
#ifdef NOVA_REFERENCE_GEOMETRIC_VISIBILITY
    return 1.0;
#else
    return surface.occlusion;
#endif
}

/// What the radiance cache adds where a path ends at `h` (arriving along `dir` with `throughput`): the diffuse light of the rest of the path.
float3 ptCacheTail<C : IRcQuery>(C rc, FrameData f, SurfaceHit h, float3 dir, BsdfInputs bs, float3 throughput)
{
    float3 cached;
    float3 gnc = dot(h.s.geometricNormal, dir) < 0.0 ? h.s.geometricNormal : -h.s.geometricNormal;
    if (rc.lookup(f, h.position, gnc, cached))
        return throughput * bs.diffuse * cached * ptMaterialVisibility(h.s);
    return float3(0, 0, 0);
}

// Carry the current closed dielectric onto direct-light segments as well as the eye segment.
DirectMedium ptDirectMedium(bool volume, bool dielectric, float3 sigmaA)
{
    DirectMedium result = {};
    result.volume = volume;
#ifdef NOVA_REFERENCE_MEDIUM_LIGHTS
    result.dielectric = dielectric;
    result.sigmaA = sigmaA;
#endif
    return result;
}

float3 ptAbsorption(float3 color, float depth)
{
    return volumeAbsorption(color, depth);
}

// Russian roulette after the first three scattering events.
bool ptSurvives(uint step, inout float3 throughput, inout Rng rng)
{
    if (step < 3)
        return true;
    float q = clamp(max(throughput.x, max(throughput.y, throughput.z)), 0.05, 0.95);
    if (nextFloat(rng) > q)
        return false;
    throughput /= q;
    return true;
}

/// Radiance arriving along the ray (origin, dir): emission, direct light at every hit and up to `maxBounces` further scattering events
/// (Russian roulette from the fourth). Bounces off (and through) smooth mirror like or glass surfaces do not use up that budget, up to
/// 3 * `maxBounces` of them (mirror on mirror reflections, the interfaces of a glass body): the path is cut by the roulette and the throughput, not by
/// the bounce count. `cameraRay`: a ray that escapes at the first segment sees the background, not the sky light.
/// `firstHitT` is the first segment length (1e4 on escape). Specular reconstruction can guide on partial coverage.
float3 ptPathEx<C : IRcQuery>(RtScene sc, float3 origin, float3 dir, inout Rng rng, FrameData f, uint maxBounces, bool cameraRay, Texture2D<float4> dfgTable,
                              SamplerState dfgSampler, C rc, out float firstHitT, out float3 firstPosition, out float3 firstNormal, out bool firstSky, out HitInfo primary, bool guideBlend = false
#ifdef NOVA_REFERENCE_CAMERA_MEDIUM
                              , float3 initialSigmaA = float3(-1, -1, -1)
#endif
                              )
{
    firstPosition = float3(0, 0, 0);
    firstNormal = float3(0, 0, 1);
    firstSky = false;
    primary = (HitInfo)0;
    primary.instance = kInvalid;
    float3 radiance = float3(0, 0, 0);
    float3 throughput = float3(1, 1, 1);
    firstHitT = 1e4;
#ifdef NOVA_REFERENCE_CAMERA_MEDIUM
    bool inMedium = all(initialSigmaA >= 0.0);
    float3 sigmaA = max(initialSigmaA, 0.0);
#else
    bool inMedium = false;
    float3 sigmaA = float3(0, 0, 0);
#endif
    // Caustics of the path tracers : the shadow rays of next event estimation cannot reach the sun through glass, so a path whose last event was a
    // refraction counts the sun's disc when it escapes into it (the photon map of the hybrid mode does that job where it is on: sc.env[0].caustic).
    bool sunByHit = false;
    float previousEnvironmentPdf = 0.0;
    const bool surfaceMap = causticMapOn(sc);
#if defined(NOVA_REFERENCE_FOG) || defined(NOVA_REFERENCE_ATMOSPHERE)
    // The surface map covers only chains that connect to a real receiving surface.
    // A scattering vertex can reach the solar disc through refraction on the camera path.
    bool afterVolumeScatter = false;
    float solarScale = 1.0;
#endif
    bool sawDiffuse = false;   // a vertex that is not a caster came before: what a caster there reflects is in the caustic map
    uint step = 0;                                   // every scattering event; `bounce` only counts those that use up the budget
    uint freeSteps = 0;
    const uint freeCap = kPtFreeStepsPerBounce * maxBounces;
#ifdef NOVA_REFERENCE_FOG
    bool fromFog = false;
#endif
    for (uint bounce = 0; bounce <= maxBounces; bounce++, step++)
    {
        HitInfo hit;
        bool hitSurface = traceClosest(sc, origin, dir, 1e30, rng, hit);
        if (guideBlend && step == 0u && hitSurface && hit.firstBlend == 1e30) primary = hit;
        if (guideBlend && step == 0u) firstHitT = min(firstHitT, hit.firstBlend);
#if defined(NOVA_REFERENCE_FOG) || defined(NOVA_REFERENCE_ATMOSPHERE)
        float limit = hitSurface ? hit.t : 1e30;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
        ReferenceAtmosphereRay airRay = referenceAtmosphereRay(sc.air, origin, dir);
        ReferenceAtmosphereSegment airSegment = referenceAtmosphereSegment(sc.air, airRay, limit);
        bool hitPlanet = airSegment.ground;
        if (hitPlanet)
        {
            if (refAtmoSphereC(airRay, 0.0) < 0.0) break; // inside the opaque planet
            limit = airSegment.end * 1000.0;
            hitSurface = false;
        }
#endif
#ifdef NOVA_REFERENCE_FOG
        float3 scatterAlbedo;
        float eventT = referenceFogFlight(sc.fog, origin, dir, limit, rng, scatterAlbedo);
#elif defined(NOVA_REFERENCE_ATMOSPHERE)
        float eventT = limit;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
        // Independent clocks: the air needs only the prefix up to the first fog event, surface or
        // boundary. A closed dielectric displaces air; its own Beer-Lambert factor is used instead.
        if (!inMedium)
        {
            airSegment.end = min(airSegment.end, eventT * 0.001);
            ReferenceAtmosphereFlight air = referenceAtmosphereFlight(sc.air, airRay, airSegment, eventT, rng);
            if (air.scattered)
            {
#ifdef NOVA_REFERENCE_FOG
                throughput *= referenceFogTransmittance(sc.fog, origin, dir, air.distance, true, rng);
                fromFog = false;
#endif
                if (!any(air.rayleigh + air.mie > 0.0)) break; // pure absorption
                origin += dir * air.distance;
                SurfaceHit vertex = {};
                vertex.position = origin;
                BsdfInputs phase = {};
                phase.n = dir;
                DirectMedium transport = ptDirectMedium(true, false, float3(0, 0, 0));
                transport.air = true;
                transport.rayleigh = air.rayleigh;
                transport.mie = air.mie;
                radiance += throughput * directLightTransport(sc, phase, vertex, f, rng, false, false, transport);
                if (bounce == maxBounces) break;
                float3 weight;
                dir = refAtmoScatterDirection(sc.air, dir, air.rayleigh, air.mie, rng, weight);
                throughput *= weight;
                if (!ptSurvives(step, throughput, rng)) break;
                sunByHit = false; // the solar disc was already sampled at this scatter
                afterVolumeScatter = true;
                solarScale = 1.0;
                sawDiffuse = true;
                continue;
            }
            throughput *= air.survival;
        }
#endif
#ifdef NOVA_REFERENCE_FOG
        throughput *= referenceFogTransmittance(sc.fog, origin, dir, eventT, true, rng);
        if (eventT < limit)
        {
            if (inMedium)
                throughput *= volumeTransmittance(sigmaA, eventT);
            throughput *= scatterAlbedo;
            origin += dir * eventT;
            SurfaceHit vertex = {};
            vertex.position = origin;
            BsdfInputs phase = {};
            phase.n = dir;
            radiance += throughput * directLightTransport(sc, phase, vertex, f, rng, false, false, ptDirectMedium(true, inMedium, sigmaA));
            PtFogSolarProposal solarProposal = ptFogSolarProposal(sc, f, bounce < maxBounces);
#if defined(NOVA_REFERENCE_ENVIRONMENT) && !defined(NOVA_REFERENCE_ATMOSPHERE)
            radiance += throughput * ptReferenceEnvironmentScatter(sc, origin, phase.n, solarProposal, rng);
#endif
            if (bounce == maxBounces)
            {
                // A terminal scatter still sees the attenuated, visible sky. HG sampling cancels its own PDF.
                // Earlier scatters get this term only on path escape, so it is never counted twice.
                if (sc.fog.ambientScale > 0.0)
                {
                    dir = referenceFogScatter(sc.fog.anisotropy, dir, rng);
                    HitInfo blocker;
                    if (!traceClosest(sc, origin, dir, 1e30, rng, blocker))
                    {
                        float tr = referenceFogTransmittance(sc.fog, origin, dir, 1e30, false, rng);
#ifdef NOVA_REFERENCE_ATMOSPHERE
                        float3 sky = skyLight(sc, f, dir) + refAtmoOuterRadiance(sc.air, dir, false);
                        sky *= referenceAtmosphereTransmittance(sc.air, origin, dir, 1e30);
                        radiance += throughput * sky * (tr * sc.fog.ambientScale);
#else
                        float3 sky = skyLight(sc, f, dir) * sc.fog.ambientScale;
#ifdef NOVA_REFERENCE_ENVIRONMENT
                        float phasePdf = referenceFogPhase(sc.fog.anisotropy, dot(phase.n, dir));
                        sky = ptReferenceEnvironmentEscape(sc, sky, dir, phasePdf, sc.fog.ambientScale);
#endif
                        radiance += throughput * sky * tr;
#endif
                    }
                }
                break;
            }
            if (!ptSurvives(step, throughput, rng))
                break;
            float phaseWeight;
            dir = ptFogContinuation(sc.fog.anisotropy, phase.n, solarProposal, rng, previousEnvironmentPdf, phaseWeight);
            throughput *= phaseWeight;
            fromFog = true;
            afterVolumeScatter = true;
            solarScale = sc.fog.sunScale;
            sawDiffuse = true;
            sunByHit = false;
            continue;
        }
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
        if (hitPlanet)
        {
            if (!any(sc.air.ground.rgb > 0.0)) break;
            if (inMedium) throughput *= volumeTransmittance(sigmaA, limit);
            SurfaceHit planet = {};
            planet.position = origin + dir * limit;
            float3 n = refAtmoWorldNormal(sc.air, planet.position);
            planet.s.geometricNormal = n;
            planet.position = offsetOrigin(planet.position, n);
            BsdfInputs ground = {};
            ground.n = n;
            DirectMedium lambert = ptDirectMedium(false, inMedium, sigmaA);
            lambert.planet = true;
            radiance += throughput * directLightTransport(sc, ground, planet, f, rng, false, false, lambert);
            if (step == 0)
            {
                firstHitT = limit;
                firstPosition = planet.position;
                firstNormal = n;
            }
            if (bounce == maxBounces) break;
            throughput *= sc.air.ground.rgb;
            if (!ptSurvives(step, throughput, rng)) break;
            float3 et, eb;
            orthonormalBasis(n, et, eb);
            float3 c = cosineHemisphere(float2(nextFloat(rng), nextFloat(rng)));
            dir = normalize(et * c.x + eb * c.y + n * c.z);
            origin = planet.position;
            afterVolumeScatter = false;
            solarScale = 1.0;
            sawDiffuse = true;
            sunByHit = false;
#ifdef NOVA_REFERENCE_FOG
            fromFog = false;
#endif
            continue;
        }
#endif
        if (!hitSurface)
        {
            bool solarContinuation = !surfaceMap;
            float escapeSolarScale = 1.0;
#if defined(NOVA_REFERENCE_FOG) || defined(NOVA_REFERENCE_ATMOSPHERE)
            solarContinuation = solarContinuation || afterVolumeScatter;
            escapeSolarScale = solarScale;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
            float3 sky = refAtmoOuterRadiance(sc.air, dir, (step == 0 && cameraRay) || (sunByHit && (!sawDiffuse || solarContinuation)), escapeSolarScale);
            if (!(step == 0 && cameraRay)) sky += skyLight(sc, f, dir);
#else
            float3 sky = step == 0 && cameraRay ? backgroundColor(sc, f, dir) : skyLight(sc, f, dir);
#endif
            float skyScale = 1.0;
#ifdef NOVA_REFERENCE_FOG
            if (fromFog)
                skyScale = sc.fog.ambientScale;
#endif
            sky *= skyScale;
#if defined(NOVA_REFERENCE_ENVIRONMENT) && !defined(NOVA_REFERENCE_ATMOSPHERE)
            sky = ptReferenceEnvironmentEscape(sc, sky, dir, previousEnvironmentPdf, skyScale);
#endif
            radiance += throughput * sky;
            if (f.sunRadiance.w > 0.0 && sunByHit && solarContinuation)
            {
                float halfSine = sin(0.5 * max(f.sunDirection.w, 1e-4));
                float chordSquared = 4.0 * halfSine * halfSine;
                float3 delta = dir - f.sunDirection.xyz;
                if (dot(delta, delta) <= chordSquared)
                    radiance += throughput * f.sunRadiance.rgb * (escapeSolarScale / (kPi * chordSquared));
            }
            if (step == 0)
            {
                firstSky = true;
                firstPosition = dir;
            }
            break;
        }
#ifdef NOVA_REFERENCE_FOG
        fromFog = false;
#endif
        previousEnvironmentPdf = 0.0; // the previous proposal cannot reach the environment through another vertex
        if (step == 0)
            firstHitT = guideBlend ? min(hit.t, hit.firstBlend) : hit.t;
        if (inMedium)
            throughput *= volumeTransmittance(sigmaA, hit.t);   // Beer-Lambert absorption of the transmissive object the path travels through
        SurfaceHit h = shadeAt(sc, hit, dir);
        if (step == 0)
        {
            firstPosition = h.position;
            firstNormal = h.s.geometricNormal;
        }
        radiance += throughput * h.s.emission;
        if (h.unlit)
            break;

#ifdef NOVA_REFERENCE_LEAVES
        if (h.s.model == kModelLeaf)
        {
            float3 r = leafReflectance(h.s), t = leafTransmittance(h.s);
            BsdfInputs leaf = {};
            leaf.diffuse = r;  // incident reflective caustic irradiance, when the photon map is explicitly used
            radiance += throughput * directLightTransport(sc, leaf, h, f, rng, false, cameraRay && step == 0u, ptDirectMedium(false, inMedium, sigmaA));
            float rPower = luminance(r), tPower = luminance(t);
            if (rPower + tPower <= 0.0)
                break;
            float reflectChance = rPower / (rPower + tPower);
#if defined(NOVA_REFERENCE_ENVIRONMENT) && !defined(NOVA_REFERENCE_ATMOSPHERE)
            radiance += throughput * ptReferenceEnvironmentLeaf(sc, leaf, h, reflectChance, bounce < maxBounces, rng);
#endif
            if (bounce == maxBounces)
                break;
            bool reflected = nextFloat(rng) < reflectChance;
            throughput *= reflected ? r / reflectChance : t / (1.0 - reflectChance);
            float3 normal = reflected ? h.s.geometricNormal : -h.s.geometricNormal;
            float3 tangent, bitangent;
            orthonormalBasis(normal, tangent, bitangent);
            float3 sampleDir = cosineHemisphere(float2(nextFloat(rng), nextFloat(rng)));
            dir = tangent * sampleDir.x + bitangent * sampleDir.y + normal * sampleDir.z;
#if defined(NOVA_REFERENCE_ENVIRONMENT) && !defined(NOVA_REFERENCE_ATMOSPHERE)
            previousEnvironmentPdf = ptLeafPdf(reflectChance, dot(dir, h.s.geometricNormal));
#endif
            origin = offsetOrigin(h, normal);
#if defined(NOVA_REFERENCE_FOG) || defined(NOVA_REFERENCE_ATMOSPHERE)
            afterVolumeScatter = false;
            solarScale = 1.0;
#endif
            sawDiffuse = true;
            sunByHit = false;  // the directional light was sampled above
            if (!ptSurvives(step, throughput, rng))
                break;
            continue;
        }
#endif

        float3 v = -dir;
        BsdfInputs bs = makeBsdf(h.s, v, dfgTable, dfgSampler);   // the BSDF the path scatters with
        BsdfInputs b = bs;                                         // the BSDF direct light sees: transmission and subsurface are paths, not lobes
        ptSurfaceLighting(b);
        float sss = saturate(h.s.subsurface);
        bs.sssWrap = float3(0, 0, 0);
        bs.diffuse = bs.diffuseFull * (1.0 - sss);
        if (isHairModel(bs.model))
            bs.diffuse = float3(0, 0, 0);
        // Direct light first (shadow rays), then the indirect bounce.
        bool casterLight = !sawDiffuse;
#if defined(NOVA_REFERENCE_FOG) || defined(NOVA_REFERENCE_ATMOSPHERE)
        casterLight = casterLight || afterVolumeScatter;
#endif
        radiance += throughput * directLightTransport(sc, b, h, f, rng, casterLight, cameraRay && step == 0u, ptDirectMedium(false, inMedium, sigmaA)) * ptMaterialVisibility(h.s);
        bool atLimit = bounce == maxBounces;
        bool freeBounce = freeSteps < freeCap && bs.alpha <= kPtSmoothAlpha;
#if defined(NOVA_REFERENCE_ENVIRONMENT) && !defined(NOVA_REFERENCE_ATMOSPHERE)
        radiance += throughput * ptReferenceEnvironmentDirect(sc, b, bs, h, v, sss, atLimit, freeBounce, rng) * ptMaterialVisibility(h.s);
#endif
        if (!isCausticCasterSurface(h.s))
        {
            sawDiffuse = true;
#if defined(NOVA_REFERENCE_FOG) || defined(NOVA_REFERENCE_ATMOSPHERE)
            afterVolumeScatter = false;
            solarScale = 1.0;
#endif
        }
        // At the budget's end a smooth surface still gets one sample: a mirror like continuation goes on (free), anything else ends in the cache below.
        bool chain = atLimit && freeBounce;
        if (atLimit && !chain)
        {
            // The path ends here: the radiance cache supplies the light that would arrive from the rest of the path (nova/rcache).
            radiance += ptCacheTail(rc, f, h, dir, bs, throughput);
            break;
        }

        float3 l = float3(0, 0, 1), w = float3(1, 1, 1);
        bool transmitted = false;
        bool sssEvent = false;
        float sampledBsdfPdf = 0.0;
        float3 exitPosition = float3(0, 0, 0), exitNormal = float3(0, 1, 0), walk = float3(1, 1, 1);
        float tw = saturate(h.s.transmission);
        bool dielectric = false;
        if (tw > 0.0 && nextFloat(rng) < tw)
        {
            dielectric = true;
            if (!ptSampleDielectric(bs, h, v, rng, l, w, transmitted))
            {
                if (atLimit)
                    radiance += ptCacheTail(rc, f, h, dir, bs, throughput);
                break;
            }
            origin = offsetOrigin(h, transmitted ? -h.s.geometricNormal : h.s.geometricNormal);
        }
        else
        {
            float pDiffuse;
            if (!ptSampleBsdf(bs, h, v, sss, rng, l, w, sssEvent, pDiffuse, sampledBsdfPdf))
            {
                if (!sssEvent)
                {
                    if (atLimit)
                        radiance += ptCacheTail(rc, f, h, dir, bs, throughput);
                    break;
                }
                // A subsurface event: walk through the material and leave at another point of the surface.
                if (!ptSubsurfaceWalk(sc, h, rng, exitPosition, exitNormal, walk))
                    break;
                w = bs.diffuseEnergy * walk / max(pDiffuse, 1e-3);
            }
            origin = isHairModel(bs.model) ? hairRayOrigin(h.position, h.s.tangent, h.s.modelParams.w, l) : offsetOrigin(h, h.s.geometricNormal);
        }
        // A smooth bounce (mirror like reflection, any bounce of a smooth glass interface) is free; at the limit only that kind goes on.
        bool smoothBounce = !sssEvent && freeBounce && (dielectric || dot(l, reflect(-v, h.s.normal)) > 0.99);
#if defined(NOVA_REFERENCE_ENVIRONMENT) && !defined(NOVA_REFERENCE_ATMOSPHERE)
        if (!dielectric && !sssEvent && ptReferenceEnvironmentNeeEligible(sc, bs, h))
            previousEnvironmentPdf = sampledBsdfPdf;
#endif
        if (atLimit && !smoothBounce)
        {
            radiance += ptCacheTail(rc, f, h, dir, bs, throughput);
            break;
        }
        if (smoothBounce)
        {
            freeSteps++;
            bounce--;   // the loop's increment cancels: the budget is not used (wraps from 0 to the same 0 after the increment)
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
        sunByHit = transmitted;
        if (transmitted)
        {
            if (h.fromInside)
                inMedium = false;
            else
            {
                inMedium = true;
                sigmaA = ptAbsorption(h.s.transmissionColor, h.s.transmissionDepth);
            }
        }

        if (!ptSurvives(step, throughput, rng))
            break;
    }
    return radiance;
}

float3 ptPath<C : IRcQuery>(RtScene sc, float3 origin, float3 dir, inout Rng rng, FrameData f, uint maxBounces, bool cameraRay, Texture2D<float4> dfgTable,
                            SamplerState dfgSampler, C rc, out float firstHitT
#ifdef NOVA_REFERENCE_CAMERA_MEDIUM
                            , float3 initialSigmaA = float3(-1, -1, -1)
#endif
                            )
{
    float3 fp, fn;
    bool fs;
    HitInfo unused;
#ifdef NOVA_REFERENCE_CAMERA_MEDIUM
    return ptPathEx(sc, origin, dir, rng, f, maxBounces, cameraRay, dfgTable, dfgSampler, rc, firstHitT, fp, fn, fs, unused, false, initialSigmaA);
#else
    return ptPathEx(sc, origin, dir, rng, f, maxBounces, cameraRay, dfgTable, dfgSampler, rc, firstHitT, fp, fn, fs, unused);
#endif
}

/// Optional biased luminance limit on one realtime path, before exposure. Preserve HDR by default.
float3 ptClampFireflies(float3 radiance, FrameData f)
{
    float cap = f.environment.y;
    if (cap <= 0.0) return radiance;
    float lum = luminance(radiance);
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
    HitInfo unused;
    float3 radiance = ptPathEx(sc, offsetOrigin(position, geometricNormal), dir, rng, f, bounces, false, dfg, samp, rc, hitDistance, hitPosition, hitNormal, sky, unused);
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

/// Real-time lobe of a hair fibre (`mode=pt`): one path that starts with a sample of the fibre BSDF (all of its lobes), the same first vertex the reference
/// takes. rgb = radiance * f / pdf, a = 1 when valid.
float4 ptHairSample<C : IRcQuery>(RtScene sc, float3 position, BsdfInputs b, float radius, uint2 pixel, FrameData f, Texture2D<float4> dfg, SamplerState samp,
                                  uint bounces, C rc, out float hitDistance)
{
    hitDistance = 1e4;
    Rng rng = makeRng(pixel, f.frameIndex * 7u + 3u);
    float3 l, w;
    if (!hairSampleLobe(hairSetup(b), rng, l, w))
        return float4(0, 0, 0, 0);
    float3 radiance = ptPath(sc, hairRayOrigin(position, b.tangent, radius, l), l, rng, f, bounces, false, dfg, samp, rc, hitDistance);
    radiance *= w;
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    return float4(ptClampFireflies(radiance, f), 1.0);
}

/// Real-time specular lobe: the radiance along one path that starts with a GGX visible normal sample (a mirror ray for smooth surfaces).
float4 ptSpecular<C : IRcQuery>(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, uint2 pixel, FrameData f,
                                Texture2D<float4> dfg, SamplerState samp, uint bounces, C rc, out float hitDistance, out bool exactMirror, out HitInfo primary)
{
    primary = (HitInfo)0;
    primary.instance = kInvalid;
    exactMirror = false;
    hitDistance = 1e4;
    Rng rng = makeRng(pixel, f.frameIndex);
    uint initial = rng.state;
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
    float3 firstPosition, firstNormal;
    bool firstSky;
    float3 radiance = ptPathEx(sc, offsetOrigin(position, geometricNormal), dir, rng, f, bounces, false, dfg, samp, rc, hitDistance, firstPosition, firstNormal, firstSky, primary, true);
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    exactMirror = roughness <= 0.04 && initial == rng.state;
    return float4(ptClampFireflies(radiance, f), 1.0);
}
