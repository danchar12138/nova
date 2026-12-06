// nova/weatherfx: surface wetness and snow cover driven by FrameData.weather (x = wetness, y = snow cover, z = rain intensity). Shared by the
// visibility surface (raster, hybrid primary) and the ray traced hit surfaces, so every mode darkens and glosses the same way.
import nova.common;
import nova.pbr;

float wfxHash(float2 p)
{
    float3 p3 = frac(float3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return frac((p3.x + p3.y) * p3.z);
}

float wfxNoise(float2 p)
{
    float2 i = floor(p);
    float2 f = frac(p);
    f = f * f * (3.0 - 2.0 * f);
    return lerp(lerp(wfxHash(i), wfxHash(i + float2(1, 0)), f.x), lerp(wfxHash(i + float2(0, 1)), wfxHash(i + float2(1, 1)), f.x), f.y);
}

float wfxFbm(float2 p)
{
    return 0.5 * wfxNoise(p) + 0.25 * wfxNoise(p * 2.03 + 11.7) + 0.125 * wfxNoise(p * 4.1 + 3.1) + 0.0625 * wfxNoise(p * 8.3 + 7.9);
}

/// Applies the wet and snowy look to `s` (in place). `position` world space, `geometricNormal` unit.
void applyWeather(float4 weather, float3 position, inout Surface s)
{
    float wet = weather.x;
    float snow = weather.y;
    if (wet <= 0.001 && snow <= 0.001)
        return;
    float up = saturate(s.geometricNormal.y);
    float2 xz = position.xz;
    if (snow > 0.001)
    {
        // Snow settles on upward facing surfaces; the cover threshold falls with the amount of snow, and the edge is broken up by noise.
        float breakup = wfxFbm(xz * 1.7) * 0.25 + wfxFbm(position.xy * 3.1 + position.zz) * 0.1;
        float cover = smoothstep(0.0, 0.25, up * snow * 1.35 - (1.0 - snow) * 0.35 - breakup + 0.12 * snow);
        cover *= saturate(s.metalness < 0.5 ? 1.0 : 0.5);
        s.baseColor = lerp(s.baseColor, float3(0.82, 0.86, 0.9), cover);
        s.roughness = lerp(s.roughness, 0.62, cover);
        s.metalness = lerp(s.metalness, 0.0, cover);
        s.normal = normalize(lerp(s.normal, s.geometricNormal, cover * 0.7));
        s.coatWeight *= 1.0 - cover;
        s.subsurface = max(s.subsurface, cover * 0.3);
        s.subsurfaceColor = lerp(s.subsurfaceColor, float3(0.55, 0.75, 1.0), cover);
        s.subsurfaceRadius = max(s.subsurfaceRadius, cover * 0.01);
        wet *= 1.0 - cover;
    }
    if (wet > 0.001)
    {
        float patch = wfxFbm(xz * 0.35);
        // Wet everywhere (more on floors), puddles collect in the low spots of the noise and only when it has rained a while.
        float amount = saturate(wet * (0.55 + 0.65 * up));
        float puddle = smoothstep(0.0, 0.12, wet - 0.62 - (patch - 0.45) * 1.1) * smoothstep(0.7, 0.95, up);
        float dark = lerp(1.0, 0.55, amount * (1.0 - s.metalness));
        s.baseColor *= dark;
        s.roughness = lerp(s.roughness, 0.04 + 0.2 * s.roughness, amount);
        s.roughness = lerp(s.roughness, 0.02, puddle);
        s.normal = normalize(lerp(s.normal, float3(0, 1, 0), puddle));
        s.occlusion = lerp(s.occlusion, 1.0, puddle * 0.5);
        s.coatWeight = max(s.coatWeight, amount * 0.35);
        s.coatRoughness = lerp(s.coatRoughness, 0.03, amount);
    }
}
