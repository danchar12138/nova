// nova/lightshadow: ray traced visibility of local lights. The per-pixel cache size does not limit the sampling pool.
// A pixel does not trace one shadow ray per shadow-casting light: it has a budget of kLocalShadowRays rays. The lights of its cluster that can
// reach it are weighted by their unshadowed contribution (importance). Lights with a big share of the total (>= 1/4, at most kLocalShadowRays - 2)
// are traced every frame ("certain"), the rest of the budget is spent on stratified draws proportional to the weight among the other lights.
// A drawn light j gets the factor v_j * W / (R * w_j) (v = traced visibility 0..1, W the weight of the pool, R the number of draws, w_j its weight),
// a light that was neither certain nor drawn gets 0: an unbiased estimate of the sum of shadowed contributions, with noise the temporal
// accumulation and the denoiser remove. When the lights that reach the pixel fit in the budget every one is traced and the result is exact.
import nova.common;
import nova.pbr;

static const uint kLocalShadowRays = 4u;

/// Visibility factors of the shadow-casting local lights at one pixel (see above). `active` is 0 when no shadow rays were traced (raster
/// without ray tracing, the forward pass): every light is then unshadowed.
struct LocalShadowSet
{
    uint idx[kLocalShadowRays];
    float fac[kLocalShadowRays];
    uint count;
    uint active;
    uint traced;   // bit k: slot k is a light traced every frame (heavy or exact), not a stochastic draw
};

LocalShadowSet emptyShadowSet()
{
    LocalShadowSet s;
    for (uint i = 0; i < kLocalShadowRays; i++)
    {
        s.idx[i] = 0xffffffffu;
        s.fac[i] = 0.0;
    }
    s.count = 0;
    s.active = 0;
    s.traced = 0;
    return s;
}

/// True for the lights whose shadow is traced (local lights with `castShadow`; directional lights in the list have none).
bool castsLocalShadow(LightData light)
{
    return (light.flags & 2u) != 0u && light.type != 2u;
}

/// The multiplier of light `i`'s contribution at a pixel with the shadow set `s`.
float localShadowFactor(LocalShadowSet s, uint i, LightData light)
{
    if (s.active == 0u || !castsLocalShadow(light))
        return 1.0;
    float v = 0.0;
    for (uint k = 0; k < s.count; k++)
        if (s.idx[k] == i)
            v += s.fac[k];
    return v;
}

/// Lights whose shadow has no soft penumbra worth denoising (point and spot lights of small radius): their contribution is exact (analytic, or traced every
/// frame), so the hybrid renderer keeps it out of the denoised signals and adds it as it is: sharp shadows and light edges (see shadeSurfaceHybrid).
bool lightIsCrisp(LightData light)
{
    return light.type != 3u && light.radius <= 0.25;
}

/// Like localShadowFactor; `direct` tells that the contribution of this light is exact at this pixel (not a stochastic draw): unshadowed lights and
/// the lights traced every frame.
float localShadowFactorEx(LocalShadowSet s, uint i, LightData light, out bool direct)
{
    direct = true;
    if (s.active == 0u || !castsLocalShadow(light))
        return 1.0;
    float v = 0.0;
    direct = false;
    for (uint k = 0; k < s.count; k++)
    {
        if (s.idx[k] == i)
        {
            v += s.fac[k];
            direct = (s.traced & (1u << k)) != 0u;
        }
    }
    return v;
}

// Keep the reservoir proposal and the evaluated beam on the same support, including hard edges.
float spotWeight(LightData light, float cosine)
{
#ifdef NOVA_REFERENCE_FINITE_LIGHTS
    if (light.spotCosInner == light.spotCosOuter)
        return step(light.spotCosOuter, cosine);
#endif
    return smoothstep(light.spotCosOuter, light.spotCosInner, cosine);
}

float localDistanceSquared(float3 toLight)
{
#ifdef NOVA_REFERENCE_FINITE_LIGHTS
    return dot(toLight, toLight);
#else
    return max(dot(toLight, toLight), 1e-4);
#endif
}

/// Importance of a light for a surface point: roughly the luminance of its unshadowed diffuse contribution (a small floor keeps lights that
/// face away reachable, the weight is only used to pick shadow rays).
float localLightImportance(LightData light, float3 position, float3 normal)
{
    float lum = max(luminance(light.color), 0.0);
    if (light.type == 2u)
        return lum * (max(dot(normal, light.direction), 0.0) + 0.03);
    float3 toLight = light.position - position;
    float dist2 = localDistanceSquared(toLight);
    float dist = sqrt(dist2);
#ifdef NOVA_REFERENCE_FINITE_LIGHTS
    if (dist <= 0.0 || (light.type != 3u && dist <= light.radius))
        return 0.0;
#endif
    float3 l = toLight / dist;
    float ndl = max(dot(normal, l), 0.0) + 0.03;
    if (light.type == 3u)
    {
        float cosEmit = dot(-l, light.direction);
        if ((light.flags & 1u) != 0u)
            cosEmit = abs(cosEmit);
        if (cosEmit <= 0.0)
            return 0.0;
        float area = 4.0 * light.halfWidth * light.halfHeight;
        return lum * cosEmit * area / dist2 * ndl;
    }
    float atten = rangeWindow(dist, light.range) / dist2;
    if (light.type == 1u)
        atten *= spotWeight(light, dot(-l, light.direction));
    return lum * atten * ndl;
}

/// The cached pass and an overflow replay must use the same shadow sampling distribution.
float localShadowWeight(LightData light, float3 position, float3 normal)
{
    if (!castsLocalShadow(light))
        return 0.0;
    return localLightImportance(light, position, normal);
}
