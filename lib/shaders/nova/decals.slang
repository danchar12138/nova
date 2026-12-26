// nova/decals: projected decals applied while a surface is shaded (see lib/nova/render/decals.ts for the buffer layout).
import nova.common;

struct DecalSurface
{
    float3 baseColor;
    float3 normal;
    float roughness;
    float metalness;
    float3 emission;
};

/// Applies every decal of the pixel's screen tile that contains `position`. dpdx/dpdy are the world position derivatives per pixel.
void applyDecals(uint bufferIndex, uint2 pixel, float3 position, float3 dpdx, float3 dpdy, float3 geometricNormal, inout DecalSurface s)
{
    ByteAddressBuffer buf = rawBuffer(bufferIndex);
    uint4 head = buf.Load4(0);
    uint count = head.x, tilesX = head.y, tile = head.w;
    if (count == 0)
        return;
    uint tileIndex = (pixel.y / tile) * tilesX + pixel.x / tile;
    uint tileBase = 16 + count * 128;
    uint2 range = buf.Load2(tileBase + tileIndex * 8);
    uint indexBase = tileBase + tilesX * head.z * 8;
    for (uint k = 0; k < range.y; k++)
    {
        uint di = buf.Load(indexBase + (range.x + k) * 4);
        uint o = 16 + di * 128;
        float4 r0 = asfloat(buf.Load4(o));
        float4 r1 = asfloat(buf.Load4(o + 16));
        float4 r2 = asfloat(buf.Load4(o + 32));
        float3 local = float3(dot(r0.xyz, position) + r0.w, dot(r1.xyz, position) + r1.w, dot(r2.xyz, position) + r2.w);
        if (any(abs(local) > 0.5))
            continue;
        float4 colorOpacity = asfloat(buf.Load4(o + 48));
        uint4 idx = buf.Load4(o + 64);   // albedo, normal, sampler, cos(maxAngle)
        float cosMax = asfloat(idx.w);
        float4 material = asfloat(buf.Load4(o + 80));   // roughness, metalness, normalScale
        float3 emissive = asfloat(buf.Load3(o + 112));

        // The decal's out axis (local +Z) in world space: surfaces turned away from it are not painted.
        float3 axis = normalize(r2.xyz);
        float facing = dot(geometricNormal, axis);
        float fade = saturate((facing - cosMax) / max((1.0 - cosMax) * 0.25 + 1e-3, 1e-3));
        // Edge fade along the projection axis keeps the paint from ending abruptly.
        fade *= saturate((0.5 - abs(local.z)) * 8.0);
        if (fade <= 0.0)
            continue;

        float2 uv = local.xy + 0.5;
        uv.y = 1.0 - uv.y;
        float2 duvdx = float2(dot(r0.xyz, dpdx), -dot(r1.xyz, dpdx));
        float2 duvdy = float2(dot(r0.xyz, dpdy), -dot(r1.xyz, dpdy));
        float4 texel = float4(1, 1, 1, 1);
        if (idx.x != kInvalid)
            texel = texture2D(idx.x).SampleGrad(samplerState(idx.z), uv, duvdx, duvdy);
        float a = saturate(texel.a * colorOpacity.a * fade);
        if (a <= 0.0)
            continue;
        s.baseColor = lerp(s.baseColor, texel.rgb * colorOpacity.rgb, a);
        if (material.x >= 0.0)
            s.roughness = lerp(s.roughness, material.x, a);
        if (material.y >= 0.0)
            s.metalness = lerp(s.metalness, material.y, a);
        s.emission += emissive * texel.rgb * a;
        if (idx.y != kInvalid)
        {
            float3 tn = texture2D(idx.y).SampleGrad(samplerState(idx.z), uv, duvdx, duvdy).xyz * 2.0 - 1.0;
            tn.xy *= material.z;
            // Tangent frame of the decal: tangent along local X, bitangent along local Y (green points up in the image).
            float3 t = normalize(r0.xyz);
            float3 b = normalize(r1.xyz);
            t = normalize(t - s.normal * dot(s.normal, t));
            b = normalize(b - s.normal * dot(s.normal, b));
            float3 perturbed = normalize(t * tn.x + b * tn.y + s.normal * max(tn.z, 0.05));
            s.normal = normalize(lerp(s.normal, perturbed, a));
        }
    }
}

/// Number of decals binned into the screen tile of `pixel` (debug view "decals").
uint decalTileCount(uint bufferIndex, uint2 pixel)
{
    ByteAddressBuffer buf = rawBuffer(bufferIndex);
    uint4 head = buf.Load4(0);
    if (head.x == 0)
        return 0;
    uint tileIndex = (pixel.y / head.w) * head.y + pixel.x / head.w;
    return buf.Load(16 + head.x * 128 + tileIndex * 8 + 4);
}
