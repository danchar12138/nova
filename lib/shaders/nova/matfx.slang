// nova/matfx: texture space effects of materials shared by the visibility buffer resolve (surface.slang) and the ray traced hit shading
// (rtscene.slang): parallax occlusion mapping of a height map, the iris parallax of the eye model and the detail normal map.
import nova.common;
import nova.pbr;

float4 matSample(MaterialData m, uint slot, float2 uv, float2 duvdx, float2 duvdy)
{
    return texture2D(m.tex[slot]).SampleGrad(samplerState(m.sampler[slot]), matSlotUv(m, slot, uv), matSlotDuv(m, slot, duvdx), matSlotDuv(m, slot, duvdy));
}

/// Parallax occlusion mapping: the uv where the view ray (`viewTS`: tangent space direction toward the camera, z along the normal) meets the height
/// field of the height map (r = height, 1 = the top, scaled by detail.x in uv units) with a linear search and one interpolation step.
float2 matParallaxUv(MaterialData m, float2 uv, float2 duvdx, float2 duvdy, float3 viewTS)
{
    float scale = m.detail.x;
    float vz = max(abs(viewTS.z), 0.05);
    float layers = lerp(32.0, 8.0, saturate(vz));
    float2 delta = -viewTS.xy / vz * scale / layers;
    float layerDepth = 1.0 / layers;
    float2 current = uv;
    float depth = 0.0;
    float height = 1.0 - matSample(m, kTexHeight, current, duvdx, duvdy).r;
    float prevHeight = height, prevDepth = 0.0;
    float2 prev = current;
    for (uint i = 0; i < 32 && depth < height; i++)
    {
        prev = current;
        prevHeight = height;
        prevDepth = depth;
        current += delta;
        depth += layerDepth;
        height = 1.0 - matSample(m, kTexHeight, current, duvdx, duvdy).r;
    }
    float after = height - depth;
    float before = prevHeight - prevDepth;
    float t = before / (before - after - 1e-6);
    return lerp(prev, current, saturate(t));
}

/// Eye model: the iris lies a little behind the cornea, so it appears shifted by the refraction of the view ray into the eye. `uv` is the planar
/// mapping of the eye mesh (iris center at 0.5, 0.5, radius `modelParams.y` in uv units, depth `modelParams.x` in uv units, cornea ior `modelParams.z`).
float2 matEyeUv(MaterialData m, float2 uv, float3 viewTS)
{
    float2 fromCenter = uv - float2(0.5, 0.5);
    float irisMask = 1.0 - smoothstep(m.modelParams.y * 0.9, m.modelParams.y * 1.15, length(fromCenter));
    // The cornea is curved more than the eyeball: the normal it refracts at is tilted outward by 0.61 of the sphere's own tilt at this offset (cornea radius 0.62 of the eyeball's).
    float3 corneaNormal = normalize(float3(fromCenter * 1.22, 1.0));
    float3 inside = refract(-viewTS, corneaNormal, 1.0 / max(m.modelParams.z, 1.0));
    float2 shift = inside.xy / max(abs(inside.z), 0.2) * m.modelParams.x;
    return uv + shift * irisMask;
}

/// Detail normal map (UDN blend): the tiled detail normal's xy bend the surface normal `nTangent` (tangent space).
float3 matDetailNormal(MaterialData m, float2 uv, float2 duvdx, float2 duvdy, float3 nTangent)
{
    float2 duv = uv * m.detail.z;
    float3 d = texture2D(m.tex[kTexDetailNormal]).SampleGrad(samplerState(m.sampler[kTexDetailNormal]), duv, duvdx * m.detail.z, duvdy * m.detail.z).xyz * 2.0 - 1.0;
    return normalize(float3(nTangent.xy + d.xy * m.detail.y, nTangent.z));
}
