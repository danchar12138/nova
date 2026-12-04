// Direct and image-based lighting of one surface point; shared by the visibility-buffer resolve (opaque) and the forward pass
// (transparent and SlangMaterial objects), so both shade identically.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.shadowdata;

struct LightingResources
{
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
};

/// Radiance (before exposure) leaving `position` toward the camera. `receiveShadow` enables the sun shadow lookup.
float3 shadeSurface(Surface s, float3 viewDir, float3 position, bool receiveShadow, uint2 pixel, FrameData f, LightingResources r)
{
    Texture2D<float4> dfgTable = r.dfg;
    SamplerState dfgSampler = r.linearClamp;
    BsdfInputs b = makeBsdf(s, viewDir, dfgTable, dfgSampler);

    float3 color = float3(0, 0, 0);
    // Sun.
    if (f.sunRadiance.w > 0.0)
    {
        float visibility = 1.0;
        if (receiveShadow)
            visibility = sunShadow(r.shadow[0], position, s.geometricNormal, -mul(f.view, float4(position, 1.0)).z, float2(pixel), f.frameIndex);
        color += evalDirect(b, f.sunDirection.xyz, f.sunRadiance.rgb) * visibility;
    }
    // Local lights.
    for (uint i = 0; i < f.lightCount; i++)
    {
        LightData light = r.lights[i];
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
        }
        if (atten > 0.0)
            color += evalDirect(b, l, light.color * atten);
    }
    // Uniform ambient (radiance = illuminance / pi) and the environment map.
    float occlusion = s.occlusion;
    float3 ambientRadiance = lerp(f.ambientGround.rgb, f.ambient.rgb, s.normal.y * 0.5 + 0.5) / kPi;
    float3 fssEss = b.f0 * b.dfg.x + b.dfg.y;
    color += ambientRadiance * (b.diffuse + fssEss + b.fmsEms) * occlusion;
    EnvData env = r.env[0];
    if (env.present != 0)
    {
        float3 irradiance = envIrradiance(env, s.normal);
        float3 reflected = reflect(-viewDir, s.normal);
        float3 specular = envSpecular(env, reflected, s.roughness);
        float specOcc = specularOcclusion(b.nov, occlusion, s.roughness);
        color += (irradiance * (b.diffuse + b.fmsEms) * occlusion) + specular * fssEss * specOcc;
    }
    return color + s.emission;
}
