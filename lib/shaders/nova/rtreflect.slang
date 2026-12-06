// nova/rtreflect: ray traced specular reflections for the resolve pass (DXR inline ray queries). One ray per pixel, sampled from the
// GGX visible normal distribution, returns the incoming radiance along it; the lighting multiplies it with the split sum DFG term.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.rtshade;
import nova.ddgidata;

/// Incoming radiance from the reflection direction (rgb) and the weight of the result (a: 0 when no usable ray exists).
float4 traceReflectionEx(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, uint2 pixel, FrameData f,
                         DdgiData dd, Texture2D<float4> dfg, SamplerState samp, out float hitDistance)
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
        radiance = hitRadiance(sc, h, dir, f, dd, rng, dfg, samp);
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
                       DdgiData dd, Texture2D<float4> dfg, SamplerState samp)
{
    float hitDistance;
    return traceReflectionEx(sc, position, geometricNormal, normal, viewDir, roughness, pixel, f, dd, dfg, samp, hitDistance);
}

/// One bounce of diffuse global illumination: the radiance arriving along one cosine weighted ray (the estimate of irradiance / pi that the
/// lighting multiplies with the diffuse albedo). The hit is shaded like a reflection hit (direct light, sun shadow, probes for further bounces).
/// rgb = radiance, a = 1 when valid; `hitDistance` is the ray length (1e4 for the sky).
float4 traceDiffuseGi(RtScene sc, float3 position, float3 geometricNormal, float3 normal, uint2 pixel, FrameData f, DdgiData dd, Texture2D<float4> dfg,
                      SamplerState samp, uint rayIndex, out float hitDistance)
{
    hitDistance = 1e4;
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
            radiance += envSpecular(env, dir, 0.6);
    }
    else
    {
        hitDistance = hit.t;
        SurfaceHit h = shadeAt(sc, hit, dir);
        radiance = hitRadiance(sc, h, dir, f, dd, rng, dfg, samp);
    }
    if (!all(isfinite(radiance)))
        return float4(0, 0, 0, 0);
    float lum = luminance(radiance);
    float cap = 40.0 * max(luminance(ambientRadiance(f, float3(0, 1, 0))) + 0.5, 0.1);
    if (lum > cap)
        radiance *= cap / lum;
    return float4(radiance, 1.0);
}

/// Visibility (0 or 1) of the first eight local lights that cast shadows (LightData.flags bit 1), by one shadow ray each toward a random
/// point of the emitter (rectangle area or sphere), so penumbrae follow the light size. Lights that do not cast shadows stay at 1.
void traceLocalShadows(RtScene sc, float3 position, float3 geometricNormal, uint2 pixel, FrameData f, out float4 visA, out float4 visB)
{
    float vis[8] = { 1, 1, 1, 1, 1, 1, 1, 1 };
    Rng rng = makeRng(pixel, f.frameIndex * 7u + 13u);
    float3 origin = offsetOrigin(position, geometricNormal);
    uint count = min(f.lightCount, 8u);
    for (uint i = 0; i < count; i++)
    {
        LightData light = sc.lights[i];
        if (light.type == 2 || (light.flags & 2u) == 0u)
            continue;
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
        if (dot(l, geometricNormal) > 0.0 && occludedMask(sc, origin, l, dist - 2e-3, 2u, rng))
            vis[i] = 0.0;
    }
    visA = float4(vis[0], vis[1], vis[2], vis[3]);
    visB = float4(vis[4], vis[5], vis[6], vis[7]);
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
