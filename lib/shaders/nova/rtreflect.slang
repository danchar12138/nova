// nova/rtreflect: ray traced specular reflections for the resolve pass (DXR inline ray queries). One ray per pixel, sampled from the
// GGX visible normal distribution, returns the incoming radiance along it; the lighting multiplies it with the split sum DFG term.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.rtshade;
import nova.ddgidata;
import nova.rcache;
import nova.lightgrid;
import nova.lightshadow;

/// Incoming radiance from the reflection direction (rgb) and the weight of the result (a: 0 when no usable ray exists).
float4 traceReflectionEx(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, uint2 pixel, FrameData f,
                         DdgiData dd, RcView rc, Texture2D<float4> dfg, SamplerState samp, out float hitDistance)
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
    float3 origin = offsetOrigin(position, geometricNormal);
    EnvData env = sc.env[0];
    float3 radiance;
    HitInfo hit;
    if (!traceClosest(sc, origin, dir, 1e30, rng, hit))
    {
        radiance = ambientRadiance(f, dir);
        if (env.present != 0)
            radiance += envSpecular(env, dir, roughness * 0.5);
    }
    else
    {
        hitDistance = hit.t;
        SurfaceHit h = shadeAt(sc, hit, dir);
        radiance = hitRadianceRc(sc, h, dir, f, dd, rc, rng, dfg, samp);
    }
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    // Fireflies: a single sample is clamped to a multiple of the sky's brightness.
    float lum = luminance(radiance);
    float cap = 40.0 * max(luminance(ambientRadiance(f, float3(0, 1, 0))) + 0.5, 0.1);
    if (lum > cap)
        radiance *= cap / lum;
    return float4(radiance, 1.0);
}

float4 traceReflection(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, uint2 pixel, FrameData f,
                       DdgiData dd, RcView rc, Texture2D<float4> dfg, SamplerState samp)
{
    float hitDistance;
    return traceReflectionEx(sc, position, geometricNormal, normal, viewDir, roughness, pixel, f, dd, rc, dfg, samp, hitDistance);
}

/// One bounce of diffuse global illumination: the radiance arriving along one cosine weighted ray (the estimate of irradiance / pi that the
/// lighting multiplies with the diffuse albedo). The hit is shaded like a reflection hit (direct light, sun shadow, probes for further bounces).
/// rgb = radiance, a = 1 when valid; `hitDistance` is the ray length (1e4 for the sky). For ReSTIR GI the sample is also returned: `hitPosition` and
/// `hitNormal` (the geometric normal of the hit), or for a ray that escapes: `sky` true, `hitPosition` = the ray direction.
float4 traceDiffuseGiSample(RtScene sc, float3 position, float3 geometricNormal, float3 normal, uint2 pixel, FrameData f, DdgiData dd, RcView rc, Texture2D<float4> dfg,
                            SamplerState samp, uint rayIndex, out float hitDistance, out float3 hitPosition, out float3 hitNormal, out bool sky)
{
    hitDistance = 1e4;
    hitPosition = float3(0, 0, 0);
    hitNormal = float3(0, 0, 1);
    sky = false;
    Rng rng = makeRng(pixel, f.frameIndex * 23u + 11u + rayIndex * 7919u);
    float3 tn, tb;
    orthonormalBasis(normal, tn, tb);
    float3 c = cosineHemisphere(float2(nextFloat(rng), nextFloat(rng)));
    float3 dir = tn * c.x + tb * c.y + normal * c.z;
    if (dot(dir, geometricNormal) <= 0.0)
        return float4(0, 0, 0, 0);
    EnvData env = sc.env[0];
    float3 radiance;
    HitInfo hit;
    if (!traceClosest(sc, offsetOrigin(position, geometricNormal), dir, 1e30, rng, hit))
    {
        radiance = ambientRadiance(f, dir);
        if (env.present != 0)
            radiance += envSpecular(env, dir, 0.0);
        sky = true;
        hitPosition = dir;
    }
    else
    {
        hitDistance = hit.t;
        SurfaceHit h = shadeAt(sc, hit, dir);
        hitPosition = h.position;
        hitNormal = h.s.geometricNormal;
        radiance = hitRadianceRc(sc, h, dir, f, dd, rc, rng, dfg, samp);
    }
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    float lum = luminance(radiance);
    float cap = 40.0 * max(luminance(ambientRadiance(f, float3(0, 1, 0))) + 0.5, 0.1);
    if (lum > cap)
        radiance *= cap / lum;
    return float4(radiance, 1.0);
}

float4 traceDiffuseGi(RtScene sc, float3 position, float3 geometricNormal, float3 normal, uint2 pixel, FrameData f, DdgiData dd, RcView rc, Texture2D<float4> dfg,
                      SamplerState samp, uint rayIndex, out float hitDistance)
{
    float3 hp, hn;
    bool sky;
    return traceDiffuseGiSample(sc, position, geometricNormal, normal, pixel, f, dd, rc, dfg, samp, rayIndex, hitDistance, hp, hn, sky);
}

/// Visibility of one local light from `origin` by a shadow ray toward a random point of its emitter (rectangle area or sphere), so penumbrae follow
/// the light size. 1 = visible, 0 = blocked (or facing away).
float traceLightVisibility(RtScene sc, LightData light, float3 origin, float3 geometricNormal, inout Rng rng)
{
    float3 target = light.position;
    if (light.type == 3)
        target += light.right * ((nextFloat(rng) * 2.0 - 1.0) * light.halfWidth) + light.up * ((nextFloat(rng) * 2.0 - 1.0) * light.halfHeight);
    else if (light.radius > 0.0)
    {
        float3 d = float3(nextFloat(rng), nextFloat(rng), nextFloat(rng)) * 2.0 - 1.0;
        target += (dot(d, d) > 1.0 ? normalize(d) : d) * light.radius;
    }
    float3 toLight = target - origin;
    float dist = length(toLight);
    float3 l = toLight / max(dist, 1e-4);
    if (dot(l, geometricNormal) <= 0.0)
        return 0.0;
    return occludedMask(sc, origin, l, dist - 2e-3, 2u, rng) ? 0.0 : 1.0;
}

/// Shadow visibility of the local lights that cast shadows (LightData.flags bit 1), with no cap on their number: see nova/lightshadow. The lights of
/// the pixel's cluster that reach it are weighted by their contribution (the heaviest kShadowCandidates are kept); at most kLocalShadowRays rays go to the
/// heavy ones and to stratified draws among the rest.
LocalShadowSet traceLocalShadows(RtScene sc, float3 position, float3 geometricNormal, float3 normal, uint2 pixel, FrameData f)
{
    LocalShadowSet set = emptyShadowSet();
    set.active = 1u;
    EnvData env = sc.env[0];
    uint listWord;
    uint visited = lightListLookup(env.lightGrid, f, pixel, position, f.lightCount, listWord);
    const uint kShadowCandidates = 32u;
    uint candIndex[kShadowCandidates];
    float candWeight[kShadowCandidates];
    uint casters = 0;
    float total = 0.0;
    uint weakest = 0;
    for (uint k = 0; k < visited; k++)
    {
        uint i = lightListIndex(env.lightGrid, listWord, k);
        LightData light = sc.lights[i];
        if (!castsLocalShadow(light))
            continue;
        float w = localLightImportance(light, position, normal);
        if (w <= 0.0)
            continue;
        if (casters < kShadowCandidates)
        {
            candIndex[casters] = i;
            candWeight[casters] = w;
            if (w < candWeight[weakest])
                weakest = casters;
            casters++;
            total += w;
        }
        else if (w > candWeight[weakest])
        {
            // Full: the weakest candidate leaves (the light it stands for is dropped: it contributes least).
            total += w - candWeight[weakest];
            candIndex[weakest] = i;
            candWeight[weakest] = w;
            weakest = 0;
            for (uint c = 1; c < kShadowCandidates; c++)
                if (candWeight[c] < candWeight[weakest])
                    weakest = c;
        }
    }
    if (casters == 0)
        return set;
    Rng rng = makeRng(pixel, f.frameIndex * 7u + 13u);
    float3 origin = offsetOrigin(position, geometricNormal);
    if (casters <= kLocalShadowRays)
    {
        // Everything that reaches the pixel fits in the budget: trace every light (exact).
        for (uint c = 0; c < casters; c++)
        {
            set.idx[set.count] = candIndex[c];
            set.fac[set.count] = traceLightVisibility(sc, sc.lights[candIndex[c]], origin, geometricNormal, rng);
            set.traced |= 1u << set.count;
            set.count++;
        }
        return set;
    }
    // Heavy lights (>= a quarter of the total weight): traced every frame.
    const uint maxCertain = kLocalShadowRays - 2u;
    float certainThreshold = total * 0.25;
    float poolWeight = total;
    uint certain = 0;
    bool isCertain[kShadowCandidates];
    for (uint c = 0; c < casters; c++)
    {
        isCertain[c] = false;
        if (certain < maxCertain && candWeight[c] >= certainThreshold)
        {
            isCertain[c] = true;
            set.idx[set.count] = candIndex[c];
            set.fac[set.count] = traceLightVisibility(sc, sc.lights[candIndex[c]], origin, geometricNormal, rng);
            set.traced |= 1u << set.count;
            set.count++;
            certain++;
            poolWeight -= candWeight[c];
        }
    }
    // The rest of the budget: stratified draws proportional to the weight among the other lights.
    uint draws = kLocalShadowRays - certain;
    if (poolWeight <= total * 1e-4)
        return set;
    float cumulative = 0.0;
    uint nextDraw = 0;
    float firstTarget = nextFloat(rng);
    for (uint c = 0; c < casters && nextDraw < draws; c++)
    {
        if (isCertain[c])
            continue;
        float w = candWeight[c];
        float lo = cumulative;
        cumulative += w;
        // Draw r sits at (r + firstTarget) / draws of the pool weight (one random offset shared by the strata keeps the draws evenly spread).
        while (nextDraw < draws && (float(nextDraw) + firstTarget) / float(draws) * poolWeight < cumulative)
        {
            if ((float(nextDraw) + firstTarget) / float(draws) * poolWeight >= lo)
            {
                set.idx[set.count] = candIndex[c];
                set.fac[set.count] = traceLightVisibility(sc, sc.lights[candIndex[c]], origin, geometricNormal, rng) * poolWeight / (float(draws) * w);
                set.count++;
            }
            nextDraw++;
        }
    }
    return set;
}

/// Visibility (0 or 1) of the sun from a surface point by one shadow ray toward a random point of the solar disc: the penumbra follows the
/// sun's angular size (the TAA or the upscaler averages the samples). Only instances that cast shadows block it.
float traceSunShadow(RtScene sc, float3 position, float3 geometricNormal, uint2 pixel, FrameData f)
{
    Rng rng = makeRng(pixel, f.frameIndex * 5u + 3u);
    float3 axis = f.sunDirection.xyz;
    float cosMax = cos(max(f.sunDirection.w, 1e-4));
    float3 t, bt;
    orthonormalBasis(axis, t, bt);
    float cosT = 1.0 - nextFloat(rng) * (1.0 - cosMax);
    float sinT = sqrt(max(0.0, 1.0 - cosT * cosT));
    float phi = 2.0 * kPi * nextFloat(rng);
    float3 l = normalize(t * (sinT * cos(phi)) + bt * (sinT * sin(phi)) + axis * cosT);
    if (dot(l, geometricNormal) <= 0.0)
        return 0.0;
    return occludedMask(sc, offsetOrigin(position, geometricNormal), l, 1e6, 2u, rng) ? 0.0 : 1.0;
}
