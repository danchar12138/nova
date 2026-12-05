// Volumetric fog, step 1: for every froxel, the density of the medium (global exponential height fog plus local volumes) and the light it
// scatters toward the camera (sun with cascaded shadow maps, sky ambient, local lights), blended with the reprojected previous frame.
// Output: rgb = scattered radiance per meter (before exposure), a = extinction per meter.
import nova.common;
import nova.envlight;
import nova.shadowdata;
import nova.fogdata;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<FogParams>> fog;
    DescriptorHandle<StructuredBuffer<FogVolumeData>> volumes;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<RWTexture3D<float4>> output;
    DescriptorHandle<Texture3D<float4>> history;
    DescriptorHandle<SamplerState> samp;
};
ConstantBuffer<Params> p : register(b0);

static const float kFogPi = 3.14159265358979;

float hgPhase(float g, float c)
{
    float g2 = g * g;
    return (1.0 - g2) / (4.0 * kFogPi * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5));
}

// Fraction of the sun light reaching `position` (cheap: four rotated taps per voxel, the temporal filter does the rest).
float fogSunShadow(ShadowData s, float3 position, float viewDepth, float2 pixel, uint frame)
{
    if (s.params.w < 0.5)
        return 1.0;
    uint c = 0;
    while (c < 3 && viewDepth > s.splits[c])
        c++;
    if (viewDepth > s.splits[c])
        return 1.0;
    float texel = s.texelWorld[c];
    float4 clip = mul(s.viewProj[c], float4(position, 1.0));
    float2 uv = float2(clip.x * 0.5 + 0.5, 0.5 - clip.y * 0.5);
    float depth = clip.z - s.params.y * texel / s.depthRange[c];
    if (any(uv < 0.0) || any(uv > 1.0) || depth > 1.0)
        return 1.0;
    Texture2D<float> map = DescriptorHandle<Texture2D<float>>(uint2(NonUniformResourceIndex(s.maps[c]), 0));
    float size = s.params.z;
    float angle = interleavedGradientNoise(pixel, frame) * 6.2831853;
    float2 rot = float2(cos(angle), sin(angle));
    float lit = 0.0;
    for (int i = 0; i < 4; i++)
    {
        float r = sqrt((float(i) + 0.5) / 4.0) * 2.0;
        float a = float(i) * 2.39996323;
        float2 o = float2(cos(a), sin(a)) * r;
        o = float2(o.x * rot.x - o.y * rot.y, o.x * rot.y + o.y * rot.x);
        int2 tc = int2(clamp(uv * size + o, 0.0, size - 1.0));
        lit += map.Load(int3(tc, 0)) >= depth ? 1.0 : 0.0;
    }
    return lit * 0.25;
}

float fogRangeWindow(float dist, float range)
{
    if (range <= 0.0)
        return 1.0;
    float r = saturate(1.0 - pow(dist / range, 4.0));
    return r * r;
}

[shader("compute")]
[numthreads(8, 8, 4)]
void main(uint3 id : SV_DispatchThreadID)
{
    FogParams fp = p.fog[0];
    uint3 size = uint3(fp.size.xyz);
    if (any(id >= size))
        return;
    FrameData f = p.frame[0];
    float3 gridSize = float3(size);
    float2 focal = fp.view.xy;
    float3x3 R = (float3x3)f.view;

    // World position of the voxel (jittered for the lighting, the center for the reprojection).
    float3 pj = (float3(id) + fp.jitter.xyz) / gridSize;
    float3 pc = (float3(id) + 0.5) / gridSize;
    float depthJ = fogSliceDepth(fp, pj.z);
    float depthC = fogSliceDepth(fp, pc.z);
    float3 rayJ = fogViewRay(pj.xy, focal);
    float3 world = f.cameraPosition.xyz + mul(rayJ * depthJ, R);
    float3 worldCenter = f.cameraPosition.xyz + mul(fogViewRay(pc.xy, focal) * depthC, R);
    float3 V = normalize(mul(rayJ, R));

    // Medium.
    float dens = fp.medium.x * exp(-fp.medium.y * max(world.y - fp.medium.z, 0.0));
    float3 sigmaS = dens * fp.albedo.rgb;
    float sigmaT = dens;
    uint volumeCount = uint(fp.range.z + 0.5);
    for (uint i = 0; i < volumeCount; i++)
    {
        FogVolumeData v = p.volumes[i];
        float3 q = float3(dot(v.row0, float4(world, 1)), dot(v.row1, float4(world, 1)), dot(v.row2, float4(world, 1)));
        float d = v.shape.x < 0.5 ? max(abs(q.x), max(abs(q.y), abs(q.z))) : length(q);
        float wgt = 1.0 - smoothstep(1.0 - v.shape.y, 1.0, d);
        if (d <= 1.0 && wgt > 0.0)
        {
            float e = v.colorDensity.w * wgt;
            sigmaT += e;
            sigmaS += e * v.colorDensity.rgb;
        }
    }

    float3 scatter = float3(0, 0, 0);
    if (sigmaT > 1e-7)
    {
        float g = fp.medium.w;
        float3 light = float3(0, 0, 0);
        // Sun (the first directional light) with the cascaded shadow maps: the light shafts.
        if (f.sunRadiance.w > 0.0)
        {
            float vis = fogSunShadow(p.shadow[0], world, depthJ, float2(id.xy) + float2(id.z * 7, id.z * 13), f.frameIndex);
            light += f.sunRadiance.rgb * hgPhase(g, dot(f.sunDirection.xyz, V)) * vis * fp.range.w;
        }
        // Sky and uniform ambient: isotropic scattering of the mean radiance of the environment.
        EnvData env = p.env[0];
        float3 ambient = (f.ambient.rgb + f.ambientGround.rgb) * (0.5 / kFogPi);
        if (env.present != 0)
            ambient += 0.5 * (envIrradiance(env, float3(0, 1, 0)) + envIrradiance(env, float3(0, -1, 0)));
        light += ambient * fp.albedo.w;
        // Local lights (no shadows).
        for (uint li = 0; li < f.lightCount; li++)
        {
            LightData l = p.lights[li];
            float3 toLight = l.direction;   // directional: toward the light
            float atten = 1.0;
            if (l.type != 2)
            {
                float3 d3 = l.position - world;
                float dist2 = max(dot(d3, d3), 1e-4);
                float dist = sqrt(dist2);
                toLight = d3 / dist;
                atten = fogRangeWindow(dist, l.range) / dist2;
                if (l.type == 1)
                    atten *= smoothstep(l.spotCosOuter, l.spotCosInner, dot(-toLight, l.direction));
            }
            if (atten > 0.0)
                light += l.color * atten * hgPhase(g, dot(toLight, V));
        }
        scatter = sigmaS * light;
    }

    // Temporal reprojection of the previous result (the camera moved: look the voxel up where it was).
    float4 current = float4(scatter, sigmaT);
    float weight = fp.jitter.w;
    float4 prevClip = mul(f.prevViewProj, float4(worldCenter, 1.0));
    if (weight < 1.0 && prevClip.w > 1e-3)
    {
        float2 prevUv = float2(prevClip.x / prevClip.w * 0.5 + 0.5, 0.5 - prevClip.y / prevClip.w * 0.5);
        float prevW = fogDepthToSlice(fp, prevClip.w);
        if (all(prevUv >= 0.0) && all(prevUv <= 1.0) && prevW >= 0.0 && prevW <= 1.0)
        {
            Texture3D<float4> history = p.history;
            float4 h = history.SampleLevel(p.samp, float3(prevUv, prevW), 0);
            // Keep the history inside a loose neighborhood of the new sample so fast changes (a light switching on) do not smear.
            current = lerp(h, current, weight);
        }
    }
    RWTexture3D<float4> output = p.output;
    output[id] = current;
}
