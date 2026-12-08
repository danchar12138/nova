// nova/specchain (ADR 0030): the two small decisions of a specular chain, shared by the ray traced reflections (rtreflect), the diffuse bounce's shading of
// metal hits (rtreflect::traceDiffuseGiSample) and the radiance cache's paths (rcache_update): which surfaces are mirror or metal like (their light leaves
// in the specular lobe, so a diffuse sample at them carries nothing) and where the specular lobe sends a ray.
import nova.common;
import nova.pbr;
import nova.sampling;
import nova.rtscene;

/// A surface whose light leaves almost only in the specular lobe (metals, mirrors): bright directional albedo, little diffuse.
bool bsdfIsMetalLike(BsdfInputs b)
{
    return luminance(b.specAlbedo + b.fmsEms) > 0.4 && luminance(b.diffuseFull) < 0.2 && b.transmission <= 0.0;
}

/// Next ray of a specular chain at the hit `h` that `dir` arrived along: the mirror direction, or for a rough surface a GGX visible normal sample
/// (isotropic, the material's roughness). False when the sample goes below the surface (that sample carries no light).
bool sampleSpecularDirection(SurfaceHit h, float3 dir, inout Rng rng, out float3 next, out float3 origin)
{
    float3 gn = dot(h.s.geometricNormal, dir) < 0.0 ? h.s.geometricNormal : -h.s.geometricNormal;
    float3 v = -dir;
    next = reflect(-v, h.s.normal);
    if (h.s.roughness > 0.04)
    {
        float3 tn, tb;
        orthonormalBasis(h.s.normal, tn, tb);
        float3 ve = float3(dot(v, tn), dot(v, tb), dot(v, h.s.normal));
        float3 hl = sampleGgxVndf(ve, h.s.roughness * h.s.roughness, float2(nextFloat(rng), nextFloat(rng)));
        next = reflect(-v, tn * hl.x + tb * hl.y + h.s.normal * hl.z);
    }
    origin = offsetOrigin(h.position, gn);
    return dot(next, gn) > 0.0;
}
