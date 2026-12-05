// Direct and image-based lighting of one surface point; shared by the visibility-buffer resolve (opaque) and the forward pass
// (transparent and SlangMaterial objects), so both shade identically.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.shadowdata;
import nova.ddgidata;
import nova.lightfn;

struct LightingResources
{
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
};

/// Radiance (before exposure) leaving `position` toward the camera. `receiveShadow` enables the sun shadow lookup. `reflection` is the ray traced
/// incoming radiance along the reflection direction (rgb) with its weight (a); weight 0 uses the environment, probes and ambient occlusion instead.
float3 shadeSurface(Surface s, float3 viewDir, float3 position, bool receiveShadow, uint2 pixel, FrameData f, LightingResources r, float4 reflection, float4 lightShadowA, float4 lightShadowB, float sunRay)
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
            visibility = sunShadow(sd, position, s.geometricNormal, -mul(f.view, float4(position, 1.0)).z, float2(pixel), f.frameIndex, f.sunDirection.w);
            if (visibility > 0.0 && sd.extra.x > 0.0 && env.linearDepth != kInvalid)
            {
                Texture2D<float> linearDepth = DescriptorHandle<Texture2D<float>>(uint2(env.linearDepth, 0));
                visibility *= contactShadow(linearDepth, f, position, s.geometricNormal, f.sunDirection.xyz, sd.extra.x, sd.extra.y, float2(pixel));
            }
        }
        color += evalDirect(b, f.sunDirection.xyz, f.sunRadiance.rgb) * visibility;
    }
    // Local lights.
    SamplerState profileSampler = r.linearClamp;
    for (uint i = 0; i < f.lightCount; i++)
    {
        LightData light = r.lights[i];
        float shadow = 1.0;
        if (i < 8 && (light.flags & 2u) != 0u)
            shadow = i < 4 ? lightShadowA[i] : lightShadowB[i - 4];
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
            else
                color += evalDirect(b, l, light.color * atten);
        }
    }
    // Uniform ambient (radiance = illuminance / pi) and the environment map; the DDGI probes (when on) replace their diffuse part with
    // light that is occluded by the scene, and darken the specular part the same way.
    float occlusion = s.occlusion;
    float3 ambientRadiance = lerp(f.ambientGround.rgb, f.ambient.rgb, s.normal.y * 0.5 + 0.5) / kPi;
    float3 fssEss = b.f0 * b.dfg.x + b.dfg.y;
    float3 skyIrradiance = ambientRadiance;
    if (env.present != 0)
        skyIrradiance += envIrradiance(env, s.normal);
    float3 diffuseIrradiance = skyIrradiance;
    float giOcclusion = 1.0;
    StructuredBuffer<DdgiData> ddgiBuffer = DescriptorHandle<StructuredBuffer<DdgiData>>(uint2(env.ddgi, 0));   // the probe grid (see nova/ddgidata)
    DdgiData dd = ddgiBuffer[0];
    if (dd.head.x != 0)
    {
        DdgiResult gi = ddgiSample(dd, position, s.normal, viewDir, reflect(-viewDir, s.normal));
        diffuseIrradiance = gi.irradiance + skyIrradiance * (1.0 - gi.coverage);
        giOcclusion = lerp(1.0, saturate(gi.skyVisibility), gi.coverage);
    }
    color += diffuseIrradiance * (b.diffuse + b.fmsEms) * occlusion;
    float3 specularIbl = ambientRadiance * fssEss * occlusion * giOcclusion;
    if (env.present != 0)
    {
        float3 reflected = reflect(-viewDir, s.normal);
        float3 specular = envSpecular(env, reflected, s.roughness);
        float specOcc = specularOcclusion(b.nov, occlusion, s.roughness) * giOcclusion;
        specularIbl += specular * fssEss * specOcc;
    }
    color += lerp(specularIbl, reflection.rgb * fssEss, reflection.a);
    return color + s.emission;
}
