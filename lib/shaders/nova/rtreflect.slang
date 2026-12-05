// nova/rtreflect: ray traced specular reflections for the resolve pass (DXR inline ray queries). One ray per pixel, sampled from the
// GGX visible normal distribution, returns the incoming radiance along it; the lighting multiplies it with the split sum DFG term.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.rtshade;
import nova.ddgidata;

/// Incoming radiance from the reflection direction (rgb) and the weight of the result (a: 0 when no usable ray exists).
float4 traceReflection(RtScene sc, float3 position, float3 geometricNormal, float3 normal, float3 viewDir, float roughness, uint2 pixel, FrameData f,
                       DdgiData dd, Texture2D<float4> dfg, SamplerState samp)
{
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
