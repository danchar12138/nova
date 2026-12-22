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

float3 matDetailSample(MaterialData m, float2 uv, float2 dx, float2 dy)
{
    float2 coordinate = matSlotUv(m, kTexDetailNormal, uv) * m.detail.z;
    return texture2D(m.tex[kTexDetailNormal]).SampleGrad(samplerState(m.sampler[kTexDetailNormal]), coordinate,
        matSlotDuv(m, kTexDetailNormal, dx) * m.detail.z, matSlotDuv(m, kTexDetailNormal, dy) * m.detail.z).xyz * 2.0 - 1.0;
}

/// Detail normal map (UDN blend): the tiled detail normal's xy bend the surface normal `nTangent` (tangent space).
float3 matDetailNormal(MaterialData m, float2 uv, float2 duvdx, float2 duvdy, float3 nTangent)
{
    float3 d = matDetailSample(m, uv, duvdx, duvdy);
    return normalize(float3(nTangent.xy + d.xy * m.detail.y, nTangent.z));
}

void applyGroundContact(InstanceData inst, MaterialData m, float y, inout Surface s)
{
#ifdef NOVA_GROUND_CONTACT
    float depth = inst.normalRow1.w;
    if (depth <= 0.0 || (m.flags & 3u) != 0u || m.model != 0u) return;
    float above = y - inst.normalRow0.w;
    float mask = (1.0 - smoothstep(0.0, depth, above)) * smoothstep(-depth, -0.3 * depth, above);
    uint packed = asuint(inst.normalRow2.w);
    float3 tint = float3(packed & 1023u, (packed >> 10u) & 1023u, (packed >> 20u) & 1023u) / 1023.0;
    s.baseColor = lerp(s.baseColor, tint, mask);
#endif
}

#ifdef NOVA_ANTITILE
float2 rotateTile(float2 p, float c, float s)
{
    return float2(c * p.x - s * p.y, s * p.x + c * p.y);
}

float3 antiTilePatch(MaterialData m, float2 uv, float2 dx, float2 dy, int2 cell, bool ray)
{
    uint h = uint(cell.x) * 747796405u + uint(cell.y) * 2891336453u + 33059u;
    h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
    h = (h >> 22u) ^ h;
    float s, c;
    sincos(float(h & 255u) * (6.2831853 / 256.0), s, c);
    float2 at = rotateTile(uv, c, s) + float2((h >> 8u) & 255u, (h >> 16u) & 255u) / 256.0;
    Texture2D<float4> tex = texture2D(m.tex[kTexBaseColor]);
    SamplerState smp = samplerState(m.sampler[kTexBaseColor]);
    if (ray) return tex.SampleLevel(smp, at, 0.0).rgb;
    return tex.SampleGrad(smp, at, rotateTile(dx, c, s), rotateTile(dy, c, s)).rgb;
}

/// Blend independently oriented patches at the vertices of a triangular lattice. Shared edges use the same patch pair.
float4 antiTileAlbedo(MaterialData m, float2 uv, float2 dx, float2 dy, bool ray)
{
    float2 p = matSlotUv(m, kTexBaseColor, uv);
    float2 q = float2(p.x - p.y * 0.57735027, p.y * 1.15470054);
    int2 cell = int2(floor(q));
    float2 f = frac(q);
    bool upper = f.x + f.y > 1.0;
    float2 coord = upper ? 1.0 - f : f;
    float3 weight = float3(1.0 - coord.x - coord.y, coord);
    // Sharpen the weights without discontinuities to avoid washing out every triangular interior.
    weight *= weight;
    weight /= dot(weight, float3(1, 1, 1));
    float2 du = matSlotDuv(m, kTexBaseColor, dx), dv = matSlotDuv(m, kTexBaseColor, dy);
    float3 a = antiTilePatch(m, p, du, dv, cell + (upper ? int2(1, 1) : int2(0, 0)), ray);
    float3 b = antiTilePatch(m, p, du, dv, cell + (upper ? int2(0, 1) : int2(1, 0)), ray);
    float3 c = antiTilePatch(m, p, du, dv, cell + (upper ? int2(1, 0) : int2(0, 1)), ray);
    return float4(a * weight.x + b * weight.y + c * weight.z, 1.0);
}
#endif
