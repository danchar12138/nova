// nova/rtshade: radiance leaving a ray hit, shared by the DDGI probe tracer (ddgi_trace.slang) and the ray traced reflections of the
// resolve pass: emission, direct light with shadow rays, and diffuse indirect light from the probe grid (or the sky without probes).
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.ddgidata;
import nova.rcache;

/// Diffuse light arriving from the sky (uniform ambient plus the environment map) at a surface facing `n`: E / pi.
float3 skyIrradiance(RtScene sc, FrameData f, float3 n)
{
    float3 sky = ambientRadiance(f, n);
    EnvData env = sc.env[0];
    if (env.present != 0)
        sky += envIrradiance(env, n);
    return sky;
}

/// Radiance leaving the (front facing) hit `h` against the ray direction `rayDir`.
float3 hitRadiance(RtScene sc, SurfaceHit h, float3 rayDir, FrameData f, DdgiData dd, inout Rng rng, Texture2D<float4> dfg, SamplerState samp)
{
    float3 radiance = h.s.emission;
    if (h.unlit)
        return radiance;
    float3 v = -rayDir;
    BsdfInputs b = makeBsdf(h.s, v, dfg, samp);
    radiance += directLight(sc, b, h, f, rng) * h.s.occlusion;
    float3 indirect = skyIrradiance(sc, f, h.s.normal);
    if (dd.head.x != 0)
    {
        float4 gi = ddgiIrradiance(dd, h.position, h.s.normal, v);
        indirect = gi.rgb + indirect * (1.0 - gi.a);
    }
    return radiance + indirect * b.diffuse * h.s.occlusion;
}

/// Like hitRadiance, but the diffuse indirect light at the hit comes from the radiance cache (nova/rcache: multiple bounces, no leaking through thin walls)
/// where it knows the voxel; the probe grid (or the sky) only answers where the cache has no entry.
float3 hitRadianceRc(RtScene sc, SurfaceHit h, float3 rayDir, FrameData f, DdgiData dd, RcView rc, inout Rng rng, Texture2D<float4> dfg, SamplerState samp)
{
    float3 radiance = h.s.emission;
    if (h.unlit)
        return radiance;
    float3 v = -rayDir;
    BsdfInputs b = makeBsdf(h.s, v, dfg, samp);
    radiance += directLight(sc, b, h, f, rng) * h.s.occlusion;
    float3 indirect;
    float3 gn = dot(h.s.geometricNormal, rayDir) < 0.0 ? h.s.geometricNormal : -h.s.geometricNormal;
    if (!rc.lookup(f, h.position, gn, indirect))
    {
        indirect = skyIrradiance(sc, f, h.s.normal);
        if (dd.head.x != 0)
        {
            float4 gi = ddgiIrradiance(dd, h.position, h.s.normal, v);
            indirect = gi.rgb + indirect * (1.0 - gi.a);
        }
    }
    return radiance + indirect * b.diffuse * h.s.occlusion;
}
