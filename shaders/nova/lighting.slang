// Direct and image-based lighting of one surface point; shared by the visibility-buffer resolve (opaque) and the forward pass
// (transparent and SlangMaterial objects), so both shade identically.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.shadowdata;
import nova.ddgidata;
import nova.lightfn;
import nova.lightgrid;
import nova.lightshadow;

// DDGI already includes unobstructed sky in the uncovered part of skyVisibility.
// Only diffuse irradiance needs that remainder filled in by the caller.
void probeLighting(EnvData env, float3 position, float3 normal, float3 viewDir, float3 skyIrradiance,
                   out float3 diffuseIrradiance, out float giOcclusion)
{
    diffuseIrradiance = skyIrradiance;
    giOcclusion = 1.0;
    StructuredBuffer<DdgiData> ddgiBuffer = DescriptorHandle<StructuredBuffer<DdgiData>>(uint2(env.ddgi, 0));
    DdgiData dd = ddgiBuffer[0];
    if (dd.head.x != 0)
    {
        DdgiResult gi = ddgiSample(dd, position, normal, viewDir, reflect(-viewDir, normal));
        diffuseIrradiance = gi.irradiance + skyIrradiance * (1.0 - gi.coverage);
        giOcclusion = saturate(gi.skyVisibility);
    }
}

struct LightingResources
{
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
};

/// The environment seen through the lobes of a hair fibre : the fibre BSDF integrated against the (prefiltered) environment over the cone of
/// directions around the fibre where its lobes R, TT and TRT live, `d(omega) = cos(theta) dtheta dphi`, theta measured from the plane perpendicular to the strand.
/// Replaces the single reflection lookup of the other models, which sees none of the sky's glints on the strands.
float3 hairEnvironment(EnvData env, BsdfInputs b)
{
    HairSetup hs = hairSetup(b);
    float thetaCenter = -asin(hs.sinO);
    float3 sum = float3(0, 0, 0);
    for (int it = 0; it < 5; it++)
    {
        float theta = thetaCenter + (float(it) - 2.0) * 0.15;
        float sinI = sin(theta), cosI = cos(theta);
        for (int ip = 0; ip < 12; ip++)
        {
            float phi = (float(ip) + 0.5) * (2.0 * kPi / 12.0);
            float3 l = hs.t * sinI + (hs.ey * cos(phi) + hs.ez * sin(phi)) * cosI;
            float visible = 0.28 * smoothstep(-0.15, 0.35, dot(l, b.n));   // the scalp and the hair behind the strand hide the rest of the sky
            sum += hairEval(hs, l) * envSpecular(env, l, 0.4) * (cosI * visible);
        }
    }
    return sum * (0.15 * (2.0 * kPi / 12.0));
}

// The visible face and the lit face may differ. The shadow ray must start on the lit side.
float3 sunOffsetNormal(Surface s, float3 l)
{
#ifdef NOVA_REFERENCE_LEAVES
    if (s.model == kModelLeaf && dot(s.geometricNormal, l) < 0.0)
        return -s.geometricNormal;
#endif
    return s.geometricNormal;
}

#ifdef NOVA_REFERENCE_LEAVES
float3 leafDirect(Surface s, float3 l, float3 irradiance)
{
    float cosine = dot(l, s.geometricNormal);
    float3 r = saturate(s.baseColor);
    float3 t = min(saturate(s.modelParams.rgb), 1.0 - r);
    return (cosine >= 0.0 ? r : t) * irradiance * (abs(cosine) / kPi);
}
#endif

/// Radiance (before exposure) leaving `position` toward the camera. `receiveShadow` enables sun visibility; resolve gates the local shadow set separately. `reflection` is the ray traced
/// incoming radiance along the reflection direction (rgb) with its weight (a); weight 0 uses the environment, probes and ambient occlusion instead.
float3 shadeSurface(Surface s, float3 viewDir, float3 position, bool receiveShadow, uint2 pixel, FrameData f, LightingResources r, float4 reflection, LocalShadowSet lightShadow, float sunRay, float4 coatReflection = float4(0, 0, 0, 0))
{
    Texture2D<float4> dfgTable = r.dfg;
    SamplerState dfgSampler = r.linearClamp;
    BsdfInputs b = makeBsdf(s, viewDir, dfgTable, dfgSampler);

    EnvData env = r.env[0];
    float3 color = float3(0, 0, 0);
    // Sun.
    if (f.sunRadiance.w > 0.0)
    {
        float visibility = 1.0;
        if (receiveShadow && sunRay >= 0.0)
            visibility = sunRay;   // ray traced sun shadow (resolve pass)
        else if (receiveShadow)
        {
            ShadowData sd = r.shadow[0];
            visibility = sunShadow(r.shadow, position, sunOffsetNormal(s, f.sunDirection.xyz), -mul(f.view, float4(position, 1.0)).z, float2(pixel), f.frameIndex, f.sunDirection.w);
            if (visibility > 0.0 && sd.contactLength > 0.0 && env.linearDepth != kInvalid)
            {
                Texture2D<float> linearDepth = DescriptorHandle<Texture2D<float>>(uint2(env.linearDepth, 0));
                visibility *= contactShadow(linearDepth, f, position, sunOffsetNormal(s, f.sunDirection.xyz), f.sunDirection.xyz, sd.contactLength, sd.contactThickness, float2(pixel));
            }
        }
#ifdef NOVA_REFERENCE_LEAVES
        if (s.model == kModelLeaf)
            color += leafDirect(s, f.sunDirection.xyz, f.sunRadiance.rgb) * visibility;
        else
#endif
            color += evalDirect(b, f.sunDirection.xyz, f.sunRadiance.rgb) * visibility;
    }
    // Local lights.
#ifndef NOVA_NO_LOCAL_LIGHTS
    SamplerState profileSampler = r.linearClamp;
    uint listWord;
    uint visited = lightListLookup(env.lightGrid, f, pixel, position, f.lightCount, listWord);   // clustered: only the lights that reach this pixel's cluster
    for (uint k = 0; k < visited; k++)
    {
        uint i = lightListIndex(env.lightGrid, listWord, k);
        LightData light = r.lights[i];
        float shadow = localShadowFactor(lightShadow, i, light);
        if (light.type == 3)
        {
            color += evalRectLight(b, position, light) * lightProfile(light, normalize(position - light.position), profileSampler) * shadow;
            continue;
        }
        float3 l = light.direction;   // directional lights: direction toward the light
        float atten = 1.0;
        if (light.type != 2)
        {
            float3 toLight = light.position - position;
            float dist2 = max(dot(toLight, toLight), 1e-4);
            float dist = sqrt(dist2);
            l = toLight / dist;
            atten = rangeWindow(dist, light.range) / dist2;
            if (light.type == 1)
            {
                float cd = dot(-l, light.direction);
                atten *= smoothstep(light.spotCosOuter, light.spotCosInner, cd);
            }
            if (atten > 0.0 && (light.ies != kInvalid || light.cookie != kInvalid))
                atten *= lightProfile(light, -l, profileSampler);
        }
        atten *= shadow;
        if (atten > 0.0)
        {
            if (light.type != 2 && light.radius > 0.0)
                color += evalSphereLight(b, position, light.position, light.radius, light.color * atten);
#ifdef NOVA_REFERENCE_LEAVES
            else if (s.model == kModelLeaf)
                color += leafDirect(s, l, light.color * atten);
#endif
            else
                color += evalDirect(b, l, light.color * atten);
        }
    }
#endif
    // Uniform ambient (radiance = illuminance / pi) and the environment map; the DDGI probes (when on) replace their diffuse part with
    // light that is occluded by the scene, and darken the specular part the same way.
    float occlusion = s.occlusion;
    float3 ambientRadiance = lerp(f.ambientGround.rgb, f.ambient.rgb, s.normal.y * 0.5 + 0.5) / kPi;
    float3 fssEss = b.specAlbedo;
    float3 skyIrradiance = ambientRadiance;
    if (env.present != 0)
        skyIrradiance += envIrradiance(env, s.normal);
    float3 diffuseIrradiance;
    float giOcclusion;
    probeLighting(env, position, s.normal, viewDir, skyIrradiance, diffuseIrradiance, giOcclusion);
    color += diffuseIrradiance * (b.diffuse + b.fmsEms) * occlusion;
    float3 specularIbl = ambientRadiance * fssEss * occlusion * giOcclusion;
    if (env.present != 0)
    {
        float3 reflected = iblReflectionDir(b, s.roughness);
        float3 specular = envSpecular(env, reflected, s.roughness);
        float specOcc = specularOcclusion(b.nov, occlusion, s.roughness) * giOcclusion;
        specularIbl += specular * fssEss * specOcc;
        if (isHairModel(b.model))
            color += hairEnvironment(env, b) * (occlusion * giOcclusion * (1.0 - reflection.a));
    }
    color += lerp(specularIbl, reflection.rgb * fssEss, reflection.a);
    // Coat (a smooth dielectric layer on top) and fuzz (sheen).
    if (b.coat > 0.0)
    {
        float3 coatIbl = ambientRadiance * occlusion * giOcclusion;
        if (env.present != 0)
            coatIbl = envSpecular(env, reflect(-viewDir, b.coatN), s.coatRoughness) * specularOcclusion(b.coatNov, occlusion, s.coatRoughness) * giOcclusion + ambientRadiance * occlusion * giOcclusion;
        color += lerp(coatIbl, coatReflection.rgb, coatReflection.a) * b.coatAlbedo;
    }
    color += skyIrradiance * b.sheenAlbedo * occlusion;
    return color + s.emission;
}

/// The result of shading one surface point for the hybrid renderer: lighting split into the signals NRD denoises (diffuse and specular, not yet
/// multiplied with the material) and the light that stays as it is (emission).
struct HybridShading
{
    bool coatDominant;    // compare integrated lobes before multiplying by stochastic hits
    float3 sun;           // direct radiance for separate shadow reconstruction
    float3 diffuse;       // radiance leaving through the diffuse lobe (before exposure)
    float3 specular;      // radiance leaving through the specular lobe
    float3 emission;      // light that is not denoised: surface emission and the exact contribution of crisp local lights
    float3 crispDiffuse;  // the diffuse part of the exact light inside `emission` (the screen space subsurface scattering needs it with the rest of the diffuse light)
    float3 diffuseAlbedo; // b.diffuse + multi scatter energy: what the diffuse lobe multiplies the arriving light with
    float3 specularAlbedo;// F0 * A + B
};

/// Like shadeSurface, with the diffuse and specular lobes kept apart. `restirDiffuse` / `restirSpecular` are the radiance of the local lights chosen by
/// ReSTIR DI (the light cloud and emissive meshes); `localLights` false skips the scene's light list.
HybridShading shadeSurfaceHybrid(Surface s, float3 viewDir, float3 position, bool receiveShadow, uint2 pixel, FrameData f, LightingResources r, float4 reflection,
                                 LocalShadowSet lightShadow, float sunRay, bool localLights, float3 restirDiffuse, float3 restirSpecular, float4 giSample, bool separateSun = false, float4 coatReflection = float4(0, 0, 0, 0),
                                 bool exactReflections = false)
{
    Texture2D<float4> dfgTable = r.dfg;
    SamplerState dfgSampler = r.linearClamp;
    BsdfInputs b = makeBsdf(s, viewDir, dfgTable, dfgSampler);
    BsdfInputs bSpec = b;
    bSpec.diffuse = float3(0, 0, 0);

    EnvData env = r.env[0];
    HybridShading o;
    o.sun = 0;
    o.coatDominant = b.coatAlbedo > luminance(b.specAlbedo);
    o.diffuse = float3(0, 0, 0);
    o.specular = float3(0, 0, 0);
    o.crispDiffuse = float3(0, 0, 0);
    o.emission = float3(0, 0, 0);
    float3 fssEss = b.specAlbedo;
    o.diffuseAlbedo = b.diffuse + b.fmsEms;
    o.specularAlbedo = fssEss + float3(b.coatAlbedo, b.coatAlbedo, b.coatAlbedo) + b.sheenAlbedo;
    float3 crispLights = float3(0, 0, 0);   // direct light composited without REBLUR
    if (f.sunRadiance.w > 0.0)
    {
        float visibility = 1.0;
        if (receiveShadow && sunRay >= 0.0)
            visibility = sunRay;
        else if (receiveShadow)
        {
            visibility = sunShadow(r.shadow, position, sunOffsetNormal(s, f.sunDirection.xyz), -mul(f.view, float4(position, 1.0)).z, float2(pixel), f.frameIndex, f.sunDirection.w);
        }
        float3 d, sp;
        evalDirectSplit(b, f.sunDirection.xyz, f.sunRadiance.rgb, d, sp);
#ifdef NOVA_REFERENCE_LEAVES
        if (s.model == kModelLeaf)
        {
            float3 leaf = leafDirect(s, f.sunDirection.xyz, f.sunRadiance.rgb);
            if (separateSun) o.sun = leaf;
            else crispLights += leaf * visibility;
            d = sp = float3(0, 0, 0);
        }
#endif
        if (separateSun)
            o.sun += d + sp;
        else if (receiveShadow && sunRay >= 0.0)
        {
            crispLights += (d + sp) * visibility;
            o.crispDiffuse += d * visibility;
        }
        else
        {
            o.diffuse += d * visibility;
            o.specular += sp * visibility;
        }
    }
#ifndef NOVA_NO_LOCAL_LIGHTS
    if (localLights)
    {
        SamplerState profileSampler = r.linearClamp;
        uint listWord;
        uint visited = lightListLookup(env.lightGrid, f, pixel, position, f.lightCount, listWord);
        for (uint k = 0; k < visited; k++)
        {
            uint i = lightListIndex(env.lightGrid, listWord, k);
            LightData light = r.lights[i];
            bool direct;
            float shadow = localShadowFactorEx(lightShadow, i, light, direct);
            direct = direct && lightIsCrisp(light);
            float3 total = float3(0, 0, 0), spec = float3(0, 0, 0);
            if (light.type == 3)
            {
                float3 prof = lightProfile(light, normalize(position - light.position), profileSampler) * shadow;
                total = evalRectLight(b, position, light) * prof;
                spec = evalRectLight(bSpec, position, light) * prof;
            }
            else
            {
                float3 l = light.direction;
                float atten = 1.0;
                if (light.type != 2)
                {
                    float3 toLight = light.position - position;
                    float dist2 = max(dot(toLight, toLight), 1e-4);
                    float dist = sqrt(dist2);
                    l = toLight / dist;
                    atten = rangeWindow(dist, light.range) / dist2;
                    if (light.type == 1)
                        atten *= smoothstep(light.spotCosOuter, light.spotCosInner, dot(-l, light.direction));
                    if (atten > 0.0 && (light.ies != kInvalid || light.cookie != kInvalid))
                        atten *= lightProfile(light, -l, profileSampler);
                }
                atten *= shadow;
                if (atten > 0.0)
                {
                    if (light.type != 2 && light.radius > 0.0)
                    {
                        total = evalSphereLight(b, position, light.position, light.radius, light.color * atten);
                        spec = evalSphereLight(bSpec, position, light.position, light.radius, light.color * atten);
                    }
                    else
                    {
                        float3 d, sp;
                        evalDirectSplit(b, l, light.color * atten, d, sp);
#ifdef NOVA_REFERENCE_LEAVES
                        if (s.model == kModelLeaf)
                        {
                            d = leafDirect(s, l, light.color * atten);
                            sp = float3(0, 0, 0);
                        }
#endif
                        total = d + sp;
                        spec = sp;
                    }
                }
            }
            if (direct)
            {
                crispLights += total;   // exact: neither noisy nor worth blurring (sharp shadows and spot edges), so it bypasses the denoiser
                o.crispDiffuse += total - spec;
            }
            else
            {
                o.specular += spec;
                o.diffuse += total - spec;
            }
        }
    }
#endif
    o.diffuse += restirDiffuse;
    o.specular += restirSpecular;
    float occlusion = s.occlusion;
    float3 ambientRadiance = lerp(f.ambientGround.rgb, f.ambient.rgb, s.normal.y * 0.5 + 0.5) / kPi;
    float3 skyIrradiance = ambientRadiance;
    if (env.present != 0)
        skyIrradiance += envIrradiance(env, s.normal);
    float3 diffuseIrradiance;
    float giOcclusion;
    probeLighting(env, position, s.normal, viewDir, skyIrradiance, diffuseIrradiance, giOcclusion);
    if (giSample.a > 0.0)
        diffuseIrradiance = giSample.rgb;   // one traced bounce replaces the probes (they still light the surfaces that bounce hits)
    o.diffuse += diffuseIrradiance * (b.diffuse + b.fmsEms) * occlusion;
    float3 specularIbl = ambientRadiance * fssEss * occlusion * giOcclusion;
    if (env.present != 0)
    {
        float3 reflected = iblReflectionDir(b, s.roughness);
        float3 specular = envSpecular(env, reflected, s.roughness);
        float specOcc = specularOcclusion(b.nov, occlusion, s.roughness) * giOcclusion;
        specularIbl += specular * fssEss * specOcc;
        if (isHairModel(b.model))
            o.emission += hairEnvironment(env, b) * (occlusion * giOcclusion * (1.0 - reflection.a));   // smooth and exact: not denoised
    }
    // Keep deterministic mirror edges out of the stochastic filter.
    float3 baseLight = lerp(specularIbl, reflection.rgb * fssEss, reflection.a);
    if (exactReflections) crispLights += baseLight;
    else o.specular += baseLight;
    if (b.coat > 0.0)
    {
        float3 coatIbl = ambientRadiance * occlusion * giOcclusion;
        if (env.present != 0)
            coatIbl = envSpecular(env, reflect(-viewDir, b.coatN), s.coatRoughness) * specularOcclusion(b.coatNov, occlusion, s.coatRoughness) * giOcclusion + ambientRadiance * occlusion * giOcclusion;
        float3 coatLight = lerp(coatIbl, coatReflection.rgb, coatReflection.a) * b.coatAlbedo;
        if (exactReflections) crispLights += coatLight;
        else o.specular += coatLight;
    }
    o.specular += skyIrradiance * b.sheenAlbedo * occlusion;
    o.emission += s.emission + crispLights;
    return o;
}
