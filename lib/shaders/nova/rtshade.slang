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

/// rc.lookup at a point jittered inside the voxel's neighbourhood (triangle distributed over +-half a cell in the surface plane): the blocks of the cache turn
/// into noise that the denoiser's accumulation averages out, a stochastic bilinear filter. A hit seen in a mirror is far from the camera, where cells are big.
bool rcLookupSmooth(RcView rc, FrameData f, float3 position, float3 gn, inout Rng rng, out float3 radiance)
{
    radiance = float3(0, 0, 0);
    if (rc.capacity == 0u)
        return false;
    float dist = length(position - f.cameraPosition.xyz);
    uint level = dist < rc.lodDistance ? 0u : 1u + (uint)floor(log2(dist / rc.lodDistance));
    float cell = rc.cellSize * exp2((float)level);
    float3 t, bt;
    orthonormalBasis(gn, t, bt);
    float2 j = (float2(nextFloat(rng), nextFloat(rng)) + float2(nextFloat(rng), nextFloat(rng)) - 1.0) * (0.5 * cell);
    if (rc.lookup(f, position + t * j.x + bt * j.y, gn, radiance))
        return true;
    return rc.lookup(f, position, gn, radiance);
}

/// hitRadianceRc for a hit that the ray may leave again (nova/rtreflect: mirror on mirror chains), with the hit's BSDF `b` (makeBsdf of the hit against
/// `rayDir`) given: also returns the diffuse type indirect radiance there (cache, else probes or sky; E / pi), which a rough or the last hit of the chain
/// reflects with its specular albedo.
float3 hitRadianceRcBsdf(RtScene sc, SurfaceHit h, float3 rayDir, FrameData f, DdgiData dd, RcView rc, inout Rng rng, BsdfInputs b, out float3 indirect)
{
    float3 v = -rayDir;
    indirect = float3(0, 0, 0);
    float3 radiance = h.s.emission;
    if (h.unlit)
        return radiance;
    radiance += directLight(sc, b, h, f, rng) * h.s.occlusion;
    float3 gn = dot(h.s.geometricNormal, rayDir) < 0.0 ? h.s.geometricNormal : -h.s.geometricNormal;
    if (!rcLookupSmooth(rc, f, h.position, gn, rng, indirect))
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
