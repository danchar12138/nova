// nova/rtreflect: ray traced specular reflections for the resolve pass (DXR inline ray queries). Raster samples per shaded surface use the
// GGX visible normal distribution. Lighting multiplies valid incoming radiance by the split-sum DFG term.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.rtshade;
import nova.ptcore;
import nova.specchain;
import nova.ddgidata;
import nova.rcache;
import nova.lightgrid;
import nova.lightshadow;

/// NOVA_NO_GLASS removes glass interfaces from the reflection chain and the hybrid camera path.
bool glassPossible()
{
#ifdef NOVA_NO_GLASS
    return false;
#else
    return true;
#endif
}

/// NOVA_NO_CHAIN_OFF removes the second hit shader used only when reflection bounces are zero.
bool chainOffPossible()
{
#ifdef NOVA_NO_CHAIN_OFF
    return false;
#else
    return true;
#endif
}

/// The chain of : radiance arriving along the ray (origin, dir) with the weight `throughput` already applied, through smooth surfaces. A hit shades with
/// its emission, direct light and diffuse indirect light (radiance cache), and where the hit is smooth (roughness <= 0.5) and `maxSegments` allows, the ray
/// goes on with one GGX sample of the hit's specular lobe weighted by its directional albedo: mirror on mirror, a chrome ball standing on a metal floor.
/// A rough hit or the last segment's hit instead reflects what the cache knows of its surroundings (specular albedo times the cached radiance). A glass hit
/// hands the rest of the ray to the path tracer. `blur` is the roughness of the sky lookup so far. `travelled`: guide distance through finite segments, capped at the first partial interface.
/// `importance` (0..1) is how much of the chain's radiance reaches the pixel (the receiving surface's reflectance): a chain only goes on while
/// importance * throughput is worth a ray, so a dielectric floor that reflects 4 % of a mirror image does not pay for the mirror's own reflections.
/// `EnvData.reflectBounces` = 0 turns the chain off .
float3 traceSpecularChain(RtScene sc, float3 origin, float3 dir, float3 throughput, float importance, uint maxSegments, float blur, inout Rng rng, FrameData f,
                          DdgiData dd, RcView rc, Texture2D<float4> dfg, SamplerState samp, out float travelled, out HitInfo primary)
{
    primary = (HitInfo)0;
    primary.instance = kInvalid;
    EnvData env = sc.env[0];
    float3 radiance = float3(0, 0, 0);
    travelled = 0.0;
    float firstBlend = 1e30;
    bool inMedium = false;          // inside a glass body: Beer-Lambert absorption of the segment
    float3 sigmaA = float3(0, 0, 0);
    for (uint segment = 0; segment < maxSegments; segment++)
    {
        HitInfo hit;
        bool found = traceClosest(sc, origin, dir, 1e30, rng, hit);
        // Use the same footprint for accepted and rejected samples. Guiding by the
        // randomly chosen endpoint biases the reconstruction toward nearby hits.
        if (segment == 0u) firstBlend = hit.firstBlend;
        if (!found)
        {
            float3 sky = ambientRadiance(f, dir);
            if (env.present != 0)
                sky += envSpecular(env, dir, blur);
            radiance += throughput * sky;
            break;
        }
        if (segment == 0u && firstBlend == 1e30) primary = hit;
        travelled += hit.t;
        if (inMedium)
            throughput *= volumeTransmittance(sigmaA, hit.t);
        SurfaceHit h = shadeAt(sc, hit, dir);
        if (chainOffPossible() && env.reflectBounces == 0u)
        {
            // Off: the single hit of the old reflections, shaded from the cache and nothing else.
            radiance += throughput * hitRadianceRc(sc, h, dir, f, dd, rc, rng, dfg, samp);
            break;
        }
        if (glassPossible() && h.s.transmission > 0.5 && !h.unlit && segment + 1u < maxSegments && importance * luminance(throughput) > 0.1)
        {
            // Glass seen in a reflection: the interface reflects or refracts by its Fresnel term (ptSampleDielectric, as the path tracer does) and the ray goes
            // on through the body; no light is gathered at the interface itself (its glints of lights are left out).
            BsdfInputs gb = makeBsdf(h.s, -dir, dfg, samp);
            float3 gl, gw;
            bool refracted;
            if (!ptSampleDielectric(gb, h, -dir, rng, gl, gw, refracted))
                break;
            throughput *= gw;
            origin = offsetOrigin(h, refracted ? -h.s.geometricNormal : h.s.geometricNormal);
            dir = gl;
            if (refracted)
            {
                inMedium = !h.fromInside;
                float depth = max(h.s.transmissionDepth, 0.0);
                sigmaA = volumeAbsorption(h.s.transmissionColor, depth);
            }
            continue;
        }
        BsdfInputs b = makeBsdf(h.s, -dir, dfg, samp);
        float3 indirect = float3(0, 0, 0);
        float3 specWeight = b.specAlbedo + b.fmsEms;
        bool goOn = segment + 1u < maxSegments && !h.unlit && h.s.roughness <= 0.5 && importance * luminance(throughput * specWeight) > 0.1;
        if (goOn && h.s.roughness <= 0.15 && bsdfIsMetalLike(b))
            radiance += throughput * h.s.emission;   // a mirror the ray leaves again: its own lights are only glints, the ray finds what they reflect
        else
            radiance += throughput * hitRadianceRcBsdf(sc, h, dir, f, dd, rc, rng, b, indirect);
        if (h.unlit)
            break;
        if (!goOn)
        {
            if (bsdfIsMetalLike(b) && h.s.roughness <= 0.5)
            {
                // The chain ends on a mirror or metal: its voxel of the cache holds nothing useful, the rest of the way is taken to lead to the sky.
                float3 rest = ambientRadiance(f, reflect(dir, h.s.normal));
                if (env.present != 0)
                    rest += envSpecular(env, reflect(dir, h.s.normal), max(blur, h.s.roughness * 0.5));
                radiance += throughput * specWeight * rest;
            }
            else
                radiance += throughput * specWeight * indirect * h.s.occlusion;
            break;
        }
        float3 next, nextOrigin;
        if (!sampleSpecularDirection(h, dir, rng, next, nextOrigin))
            break;
        throughput *= specWeight;
        origin = nextOrigin;
        dir = next;
        blur = max(blur, h.s.roughness * 0.5);
    }
    if (firstBlend < 1e30) travelled = firstBlend;
    return radiance;
}

/// How much of a reflection's radiance the surface `s` seen along `viewDir` passes on: the luminance of its Fresnel reflectance (Schlick; the base color
/// for metals, the ior's F0 for dielectrics). Gates the effort of the chain (traceSpecularChain).
float reflectionImportance(Surface s, float3 viewDir)
{
    float r = (s.ior - 1.0) / (s.ior + 1.0);
    float3 f0 = lerp(float3(r * r, r * r, r * r) * s.specularWeight, s.baseColor, s.metalness);
    float nov = saturate(dot(s.normal, viewDir));
    float k = pow(1.0 - nov, 5.0);
    return saturate(luminance(f0 + (1.0 - f0) * k));
}

float4 traceReflectionSample(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, float importance, float2 u, inout Rng rng, FrameData f,
                         DdgiData dd, RcView rc, Texture2D<float4> dfg, SamplerState samp, out float hitDistance, out HitInfo primary)
{
    primary = (HitInfo)0;
    primary.instance = kInvalid;
    hitDistance = 1e4;
    float3 dir = reflect(-viewDir, normal);
    if (roughness > 0.04)
    {
        float3 tn, tb;
        orthonormalBasis(normal, tn, tb);
        float3 ve = float3(dot(viewDir, tn), dot(viewDir, tb), dot(viewDir, normal));
        float3 hl = sampleGgxVndf(ve, roughness * roughness, u);
        dir = reflect(-viewDir, tn * hl.x + tb * hl.y + normal * hl.z);
    }
    if (dot(dir, geometricNormal) <= 0.0)
        return float4(0, 0, 0, 0);
    float travelled;
    float3 radiance = traceSpecularChain(sc, offsetOrigin(position, geometricNormal), dir, float3(1, 1, 1), importance, max(sc.env[0].reflectBounces, 1u), roughness * 0.5, rng, f, dd, rc, dfg, samp, travelled, primary);
    if (travelled > 0.0)
        hitDistance = min(travelled, 1e4);
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    return float4(ptClampFireflies(radiance, f), 1.0);
}

// Centered strata on both axes, even for a non-power-of-two ray budget.
// Rank the bit-reversed index by counting earlier subtrees. Flip alternating
// bits so four rays form a rotated grid instead of clustering on the diagonal.
float2 mirrorOffset(uint index, uint count)
{
    uint y = 0u, remaining = count;
    [unroll] for (uint bit = 0u; bit < 6u; ++bit)
    {
        uint first = (bit & 1u);
        uint size = (remaining + 1u - first) >> 1u;
        bool second = ((index >> bit) & 1u) != first;
        if (second) y += size;
        remaining = second ? remaining - size : size;
    }
    return (float2(index,y) + 0.5) / float(count) - 0.5;
}

// Randomly shifted Hammersley points stratify the first visible-normal sample.
// Average valid incoming radiance separately from ray coverage so rejected rays
// keep exactly their share of the environment in the split-sum lighting pass.
float4 traceReflectionEx(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, float importance, uint2 pixel, FrameData f,
                         DdgiData dd, RcView rc, Texture2D<float4> dfg, SamplerState samp, out float hitDistance, out bool exactMirror, out HitInfo primary, out uint samples, bool centerPixel, uint2 projection = uint2(0, 1), uint materialFlags = 0u,
                         float3 dpdx = float3(0), float3 dpdy = float3(0), bool spatialGuide = false)
{
    // Keep raster reflection strata stable in screen space. The temporal resolve can
    // then accumulate a moving surface without turning every frame into a new
    // independent firefly pattern. Motion and projection still change the hit.
    primary = (HitInfo)0;
    primary.instance = kInvalid;
    samples = 0;
    exactMirror = false;
    Rng rng = makeRng(pixel, 0u);
    float2 shift = float2(0, 0);
    if (roughness > 0.04)
        shift = float2(nextFloat(rng), nextFloat(rng));
#ifndef NOVA_RASTER
    // Stratify the visible-normal disk across nearby pixels. Slow fixed-point
    // rotation avoids replacing the entire rough lobe between adjacent frames.
    // Only advance when the matching distance reconstruction will run.
    if (spatialGuide && roughness > 0.04)
    {
        uint2 phase = pixel.x * uint2(0x88a7ec04u, 0xc2339c51u)
                    + pixel.y * uint2(0x593bc48bu, 0x74489babu)
                    + f.frameIndex * uint2(0x049b11bbu, 0x01976e5fu);
        shift = frac(float2(phase >> 8u) / 16777216.0 + shift * 0.08);
    }
    uint initial = rng.state;
    float4 reflected = traceReflectionSample(sc, position, geometricNormal, normal, viewDir, roughness, importance, shift, rng, f, dd, rc, dfg, samp, hitDistance, primary);
    // Rough directions, stochastic opacity, secondary scattering and sampled lights need reconstruction.
    exactMirror = roughness <= 0.04 && reflected.a > 0.0 && initial == rng.state;
    return reflected;
#else
    // MaterialData.flags: bit 12 selects a view-local count minus one above the UV bits (16..25).
    uint budget = sc.env[0].reflectionSamples;
    uint count = (materialFlags & (1u << 12)) != 0 ? 1u + (materialFlags >> 26) : clamp(budget & 255u, 1u, 64u);
    uint mask = budget >> 8;
    if (mask != 0 && count > 1)
    {
        Texture2D<float> weights = DescriptorHandle<Texture2D<float>>(uint2(mask - 1u, 0));
        uint w, h;
        weights.GetDimensions(w, h);
        uint2 at = ((pixel * 2u + 1u) * uint2(w, h)) / (2u * uint2(f.screen.xy));
        uint weight = uint(round(weights.Load(int3(at, 0)) * 255.0));
        count = 1u + (weight * (count - 1u) + 127u) / 255u;
    }
    // Partition the same point set as a single count * projections dispatch. A shared random
    // shift keeps each subset unbiased. Secondary rays use distinct streams even for mirrors.
    uint first = projection.x * count;
    float total = float(count) * float(projection.y);
    // A delta lobe has no angular variance. Spend its extra paths on the receiver
    // footprint instead. Keep the authored shading normal and material at the center.
    bool integrate = count > 1u && roughness <= 0.04;
    if (centerPixel && integrate) samples = count;
    float radius = projection.y > 1u ? sqrt(residualPixelVariance(f)) : 1.0;
    float4 sum = float4(0, 0, 0, 0);
    hitDistance = 1e4;
    [loop] for (uint i = 0; i < count; i++)
    {
        float2 u = shift;
        uint path = first + i;
        if (path != 0)
        {
            float radical = float(reversebits(path)) * (1.0 / 4294967296.0);
            u = frac(shift + float2(float(path) / total, radical));
            rng = makeRng(pixel, path * 0x9e3779b9u);
        }
        float distance;
        float3 origin = position, eye = viewDir;
        if (integrate)
        {
            float2 offset = mirrorOffset(i, count) * radius;
            // The receiver was evaluated at center - jitter. An integrated mirror
            // footprint belongs to the pixel center even while its material jitters.
            if (samples > 0) offset += f.jitter.xy;
            float3 delta = offset.x * dpdx + offset.y * dpdy;
            // Perspective-correct displacement on the local triangle plane. Never
            // cross the horizon or project a sample behind the near clip plane.
            float depth = dot(f.cameraPosition.xyz - position, f.view[2].xyz);
            float denom = parallelProjection(f) ? 1.0 : 1.0 + dot(delta, f.view[2].xyz) / depth;
            float3 point = position + delta / max(denom, 1e-6);
            if (denom > 0.0 && dot(f.cameraPosition.xyz - point, f.view[2].xyz) >= f.cameraPosition.w)
            {
                origin = point;
                eye = cameraViewDirection(f, point);
            }
        }
        HitInfo candidate;
        float4 ray = traceReflectionSample(sc, origin, geometricNormal, normal, eye, roughness, importance, u, rng, f, dd, rc, dfg, samp, distance, candidate);
        if (i == 0) hitDistance = distance;
        if (i == count / 2u) primary = candidate;
        sum += ray;
    }
    return float4(sum.rgb / max(1.0, sum.a), sum.a / float(count));
#endif
}

float4 traceReflection(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, uint2 pixel, FrameData f,
                       DdgiData dd, RcView rc, Texture2D<float4> dfg, SamplerState samp)
{
    float hitDistance;
    bool exactMirror;
    HitInfo primary;
    uint samples;
    return traceReflectionEx(sc, position, geometricNormal, normal, viewDir, roughness, 1.0, pixel, f, dd, rc, dfg, samp, hitDistance, exactMirror, primary, samples, false);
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
        if (chainOffPossible() && env.reflectBounces == 0u)
            radiance = hitRadianceRc(sc, h, dir, f, dd, rc, rng, dfg, samp);
        else
        {
            BsdfInputs hb = makeBsdf(h.s, -dir, dfg, samp);
            float3 hitIndirect;
            radiance = hitRadianceRcBsdf(sc, h, dir, f, dd, rc, rng, hb, hitIndirect);
            float3 specWeight = hb.specAlbedo + hb.fmsEms;
            float3 next, nextOrigin;
            // A metal or mirror hit sends its light out through the specular lobe: the diffuse bounce sees what that lobe reflects .
            if (!h.unlit && bsdfIsMetalLike(hb) && sampleSpecularDirection(h, dir, rng, next, nextOrigin))
            {
                float travelledGi;
                HitInfo ignored;
                radiance += traceSpecularChain(sc, nextOrigin, next, specWeight, 0.5, min(env.reflectBounces, 2u), h.s.roughness * 0.5, rng, f, dd, rc, dfg, samp, travelledGi, ignored);
            }
        }
    }
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    return float4(ptClampFireflies(radiance, f), 1.0);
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
float traceLightVisibility(RtScene sc, LightData light, float3 position, float3 geometricNormal, bool leaf, inout Rng rng)
{
    float3 target = light.position;
    if (light.type == 3)
        target += light.right * ((nextFloat(rng) * 2.0 - 1.0) * light.halfWidth) + light.up * ((nextFloat(rng) * 2.0 - 1.0) * light.halfHeight);
    else if (light.radius > 0.0)
    {
        float3 d = float3(nextFloat(rng), nextFloat(rng), nextFloat(rng)) * 2.0 - 1.0;
        target += (dot(d, d) > 1.0 ? normalize(d) : d) * light.radius;
    }
#ifdef NOVA_REFERENCE_LEAVES
    if (leaf && dot(target - position, geometricNormal) < 0.0)
        geometricNormal = -geometricNormal;
#endif
    float3 origin = offsetOrigin(position, geometricNormal);
    float3 toLight = target - origin;
    float dist = length(toLight);
    float3 l = toLight / max(dist, 1e-4);
    if (dot(l, geometricNormal) <= 0.0)
        return 0.0;
    return occludedMask(sc, origin, l, dist - 2e-3, 2u, rng) ? 0.0 : 1.0;
}

/// Cache small lists in full. On overflow the cache only needs to retain the heavy lights:
/// the stratified draws replay the cluster list with the weight of every eligible caster.
LocalShadowSet traceLocalShadows(RtScene sc, float3 position, float3 geometricNormal, float3 normal, uint2 pixel, FrameData f, bool leaf, uint projection = 0)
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
    const float certainShare = 0.25;
    for (uint k = 0; k < visited; k++)
    {
        uint i = lightListIndex(env.lightGrid, listWord, k);
        float w = localShadowWeight(sc.lights[i], position, normal);
        if (w <= 0.0)
            continue;
        total += w;
        if (casters < kShadowCandidates)
        {
            candIndex[casters] = i;
            candWeight[casters] = w;
        }
        else if (w >= total * certainShare)
        {
            // The threshold can only grow. A cached light already below it can never be
            // certain, and at most four lights can meet it, so a slot is always available.
            for (uint c = 0; c < kShadowCandidates; c++)
            {
                if (candWeight[c] < total * certainShare)
                {
                    candIndex[c] = i;
                    candWeight[c] = w;
                    break;
                }
            }
        }
        casters++;
    }
    if (casters == 0)
        return set;
    Rng rng = makeRng(pixel, f.frameIndex * 7u + 13u + projection * 0x9e3779b9u);
    if (casters <= kLocalShadowRays)
    {
        // Everything that reaches the pixel fits in the budget: trace every light (exact).
        for (uint c = 0; c < casters; c++)
        {
            set.idx[set.count] = candIndex[c];
            set.fac[set.count] = traceLightVisibility(sc, sc.lights[candIndex[c]], position, geometricNormal, leaf, rng);
            set.traced |= 1u << set.count;
            set.count++;
        }
        return set;
    }
    // Heavy lights (>= a quarter of the total weight): traced every frame.
    const uint maxCertain = kLocalShadowRays - 2u;
    float certainThreshold = total * certainShare;
    float poolWeight = total;
    uint certain = 0;
    for (uint c = 0; c < min(casters, kShadowCandidates); c++)
    {
        if (certain < maxCertain && candWeight[c] >= certainThreshold)
        {
            set.idx[set.count] = candIndex[c];
            set.fac[set.count] = traceLightVisibility(sc, sc.lights[candIndex[c]], position, geometricNormal, leaf, rng);
            set.traced |= 1u << set.count;
            set.count++;
            certain++;
            poolWeight -= candWeight[c];
            candWeight[c] = 0.0;
        }
    }
    // The rest of the budget: stratified draws proportional to the weight among the other lights.
    uint draws = kLocalShadowRays - certain;
    if (poolWeight <= total * 1e-4)
        return set;
    float cumulative = 0.0;
    uint nextDraw = 0;
    float firstTarget = nextFloat(rng);
    bool overflow = casters > kShadowCandidates;
    uint candidates = overflow ? visited : casters;
    for (uint c = 0; c < candidates && nextDraw < draws; c++)
    {
        uint i;
        float w;
        if (overflow)
        {
            i = lightListIndex(env.lightGrid, listWord, c);
            bool alreadyTraced = false;
            [unroll]
            for (uint j = 0; j < maxCertain; j++)
                alreadyTraced = alreadyTraced || (j < certain && i == set.idx[j]);
            if (alreadyTraced)
                continue;
            w = localShadowWeight(sc.lights[i], position, normal);
        }
        else
        {
            i = candIndex[c];
            w = candWeight[c];
        }
        if (w <= 0.0)
            continue;
        float lo = cumulative;
        cumulative += w;
        // Draw r sits at (r + firstTarget) / draws of the pool weight (one random offset shared by the strata keeps the draws evenly spread).
        while (nextDraw < draws && (float(nextDraw) + firstTarget) / float(draws) * poolWeight < cumulative)
        {
            if ((float(nextDraw) + firstTarget) / float(draws) * poolWeight >= lo)
            {
                set.idx[set.count] = i;
                set.fac[set.count] = traceLightVisibility(sc, sc.lights[i], position, geometricNormal, leaf, rng) * poolWeight / (float(draws) * w);
                set.count++;
            }
            nextDraw++;
        }
    }
    return set;
}

/// Visibility (0 or 1) of the sun from a surface point by one shadow ray toward a random point of the solar disc: the penumbra follows the
/// sun's angular size. Pack the nearest accepted blocker distance into a SIGMA penumbra without tracing a second ray.
float traceSunShadowSample(RtScene sc, float3 position, float3 geometricNormal, uint2 pixel, FrameData f, out float penumbra, uint projection = 0, bool reconstruct = true)
{
    penumbra = 0.0;
    Rng rng = makeRng(pixel, f.frameIndex * 5u + 3u + projection * 0x9e3779b9u);
    float3 axis = f.sunDirection.xyz;
    // Evaluate 1-cos(radius) without cancellation. A zero-radius sun must
    // trace the axis exactly, even on GPUs with approximate trig instructions.
    float halfSin = sin(0.5 * f.sunDirection.w);
    float3 t, bt;
    orthonormalBasis(axis, t, bt);
    float2 u;
    u.x = nextFloat(rng);
    u.y = nextFloat(rng);
    if (reconstruct)
    {
        // A jittered lattice in solid angle and azimuth. Spatial increments minimize
        // low-frequency error over rotated disc cuts. Advance both coordinates each
        // frame, in fixed point so the sequence does not freeze at large frame indices.
        uint2 phase = pixel.x * uint2(0x88a7ec04u, 0xc2339c51u)
                    + pixel.y * uint2(0x593bc48bu, 0x74489babu)
                    + f.frameIndex * uint2(0x626b327du, 0xe85fb3ebu) + pcgHash(projection);
        u = frac(float2(phase >> 8u) / 16777216.0 + (u - 0.5) * 0.08);
    }
    float oneMinusCos = u.x * (2.0 * halfSin * halfSin);
    float cosT = 1.0 - oneMinusCos;
    float sinT = sqrt(max(0.0, oneMinusCos * (2.0 - oneMinusCos)));
    float phi = 2.0 * kPi * u.y;
    float3 l = normalize(t * (sinT * cos(phi)) + bt * (sinT * sin(phi)) + axis * cosT);
    if (dot(l, geometricNormal) <= 0.0)
        return 0.0;
    float blocker;
    bool blocked = occludedMask(sc, offsetOrigin(position, geometricNormal), l, 1e6, 2u, rng, blocker, reconstruct);
    // NRD SIGMA_FrontEnd_PackPenumbra: world-space radius, FP16_MAX means sky.
    penumbra = reconstruct && blocked ? min(0.5 * blocker * tan(f.sunDirection.w), 32768.0) : 65504.0;
    return blocked ? 0.0 : 1.0;
}

/// Single-sample solar visibility for passes that do not reconstruct the penumbra.
float traceSunShadow(RtScene sc, float3 position, float3 geometricNormal, uint2 pixel, FrameData f, uint projection = 0)
{
    float penumbra;
    return traceSunShadowSample(sc, position, geometricNormal, pixel, f, penumbra, projection, false);
}
