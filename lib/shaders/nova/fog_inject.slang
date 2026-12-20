// Volumetric fog, step 1: for every froxel, the density of the medium (global exponential height fog plus local volumes) and the light it
// scatters toward the camera (sun with cascaded shadow maps, sky ambient, local lights), blended with the reprojected previous frame.
// Output: rgb = scattered radiance per meter (before exposure), a = extinction per meter.
import nova.common;
import nova.envlight;
import nova.shadowdata;
import nova.fogdata;
import nova.lightgrid;
import nova.sampling;
#ifdef NOVA_RT
import nova.rtscene;
#endif

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<FogParams>> fog;
    DescriptorHandle<StructuredBuffer<float4>> volumes;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<SamplerState> linearClamp;
#ifdef NOVA_RT
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
#else
    uint2 tlas;
#endif
    DescriptorHandle<RWTexture3D<float4>> output;
    DescriptorHandle<Texture3D<float4>> history;
    DescriptorHandle<SamplerState> samp;
};
ConstantBuffer<Params> p : register(b0);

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

#ifdef NOVA_RT
RtScene fogScene()
{
    RtScene sc;
    sc.instances = p.instances;
    sc.materials = p.materials;
    sc.lights = p.lights;
    sc.env = p.env;
    sc.tlas = p.tlas;
    sc.linearClamp = p.linearClamp;
    return sc;
}

/// Visibility of the sun from `world` (0 or 1): one ray toward a random point of the solar disc, the penumbra follows its angular size.
float fogSunRay(float3 world, FrameData f, inout Rng rng)
{
    float3 axis = f.sunDirection.xyz;
    float cosMax = cos(max(f.sunDirection.w, 1e-4));
    float3 t, bt;
    orthonormalBasis(axis, t, bt);
    float cosT = 1.0 - nextFloat(rng) * (1.0 - cosMax);
    float sinT = sqrt(max(0.0, 1.0 - cosT * cosT));
    float phi = 2.0 * kFogPi * nextFloat(rng);
    float3 l = normalize(t * (sinT * cos(phi)) + bt * (sinT * sin(phi)) + axis * cosT);
    return occludedMask(fogScene(), world, l, 1e6, 2u, rng) ? 0.0 : 1.0;
}

/// Visibility of a local light from `world` by one ray toward a random point of its emitter.
float fogLightRay(LightData l, float3 world, inout Rng rng)
{
    float3 target = l.position;
    if (l.type == 3)
        target += l.right * ((nextFloat(rng) * 2.0 - 1.0) * l.halfWidth) + l.up * ((nextFloat(rng) * 2.0 - 1.0) * l.halfHeight);
    else if (l.radius > 0.0)
    {
        float3 d = float3(nextFloat(rng), nextFloat(rng), nextFloat(rng)) * 2.0 - 1.0;
        target += (dot(d, d) > 1.0 ? normalize(d) : d) * l.radius;
    }
    float3 toLight = target - world;
    float dist = length(toLight);
    if (dist < 2e-2)
        return 1.0;
    return occludedMask(fogScene(), world, toLight / dist, dist - 2e-2, 2u, rng) ? 0.0 : 1.0;
}
#endif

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
    float3x3 R = (float3x3)f.view;

    // World position of the voxel (jittered for the lighting, the center for the reprojection).
    float3 pj = (float3(id) + fp.jitter.xyz) / gridSize;
    float3 pc = (float3(id) + 0.5) / gridSize;
    float depthJ = fogSliceDepth(fp, pj.z);
    float depthC = fogSliceDepth(fp, pc.z);
    float3 rayJ = fogViewRay(pj.xy, fp);
    float3 world = f.cameraPosition.xyz + mul(fogViewOrigin(pj.xy, fp) + rayJ * depthJ, R);
    float3 worldCenter = f.cameraPosition.xyz + mul(fogViewOrigin(pc.xy, fp) + fogViewRay(pc.xy, fp) * depthC, R);
    float3 V = normalize(mul(rayJ, R));

    // Medium.
    float3 sigmaS;
    float sigmaT = fogMediumAt(fp, p.volumes, world, sigmaS);
    uint rtFlags = uint(fp.rt.x + 0.5);
    Rng rng = makeRng(id.xy + uint2(id.z * 31u, id.z * 57u), f.frameIndex * 3u + 1u);

    float3 scatter = float3(0, 0, 0);
    if (any(sigmaS > 0.0))
    {
        float g = fp.medium.w;
        float3 light = float3(0, 0, 0);
        // Sun (the first directional light): ray traced visibility over the whole view distance where the acceleration structure exists, the
        // cascaded shadow maps otherwise (and, with the rays, for the casters outside the structure, which the maps then hold alone).
        if (f.sunRadiance.w > 0.0)
        {
            float vis = 1.0;
            ShadowData sd = p.shadow[0];
            bool csm = sd.params.w > 0.5;
#ifdef NOVA_RT
            if ((rtFlags & kFogRtSun) != 0u)
            {
                vis = fogSunRay(world, f, rng);
                if (vis > 0.0 && csm)
                    vis *= fogSunShadow(sd, world, depthJ, float2(id.xy) + float2(id.z * 7, id.z * 13), f.frameIndex);
            }
            else
#endif
                vis = fogSunShadow(sd, world, depthJ, float2(id.xy) + float2(id.z * 7, id.z * 13), f.frameIndex);
            light += f.sunRadiance.rgb * hgPhase(g, dot(f.sunDirection.xyz, V)) * vis * fp.range.w * fogIncidentTransmittance(fp, p.volumes, world, f.sunDirection.xyz, 1e30, true);
        }
        // Sky and uniform ambient: isotropic scattering of the mean radiance of the environment.
        EnvData env = p.env[0];
        float3 ambient = (f.ambient.rgb + f.ambientGround.rgb) * (0.5 / kFogPi);
        if (env.present != 0)
            ambient += 0.5 * (envIrradiance(env, float3(0, 1, 0)) + envIrradiance(env, float3(0, -1, 0)));
        light += ambient * fp.albedo.w;
        // Local lights, from the cluster the froxel lies in (the same lists the lighting passes read). Lights that cast shadows trace a ray toward
        // their emitter; with more of them than the per-froxel budget the rays go to lights picked by their share of the light, so the estimate stays
        // unbiased and the temporal filter averages it.
        float2 pixel = pj.xy * f.screen.xy;
        uint listWord;
        uint visited = lightListLookup(env.lightGrid, f, uint2(pixel), world, f.lightCount, listWord);
        uint casters = 0;
        float casterSum = 0.0;
        bool traceLocal = false;
#ifdef NOVA_RT
        traceLocal = (rtFlags & kFogRtLocal) != 0u;
#endif
        for (uint k = 0; k < visited; k++)
        {
            LightData l = p.lights[lightListIndex(env.lightGrid, listWord, k)];
            float3 toLight;
            float dist;
            float3 term = fogLocalLight(fp, p.volumes, l, world, V, g, toLight, dist);
            if (!any(term > 0.0))
                continue;
            if (traceLocal && l.type != 2 && (l.flags & 2u) != 0u)
            {
                casters++;
                casterSum += max(term.x + term.y + term.z, 1e-8);
            }
            else
                light += term;
        }
#ifdef NOVA_RT
        if (casters > 0)
        {
            uint budget = uint(fp.rt.y);
            bool all = casters <= budget;
            uint rays = all ? casters : budget;
            float cum = 0.0, target = 0.0;
            uint slot = 0;
            if (!all)
                target = (float(slot) + nextFloat(rng)) / float(rays) * casterSum;
            for (uint k = 0; k < visited && slot < rays; k++)
            {
                LightData l = p.lights[lightListIndex(env.lightGrid, listWord, k)];
                if (l.type == 2 || (l.flags & 2u) == 0u)
                    continue;
                float3 toLight;
                float dist;
                float3 term = fogLocalLight(fp, p.volumes, l, world, V, g, toLight, dist);
                if (!any(term > 0.0))
                    continue;
                float w = max(term.x + term.y + term.z, 1e-8);
                if (all)
                {
                    light += term * fogLightRay(l, world, rng);
                    slot++;
                }
                else
                {
                    cum += w;
                    // A light can take several consecutive slots when its share is large.
                    while (slot < rays && cum >= target)
                    {
                        light += term * fogLightRay(l, world, rng) * (casterSum / (w * float(rays)));
                        slot++;
                        target = (float(slot) + nextFloat(rng)) / float(rays) * casterSum;
                    }
                }
            }
        }
#endif
        scatter = sigmaS * light;
    }

    // Temporal reprojection of the previous result (the camera moved: look the voxel up where it was).
    float4 current = float4(scatter, sigmaT);
    float weight = fp.jitter.w;
    float4 prevClip = mul(f.prevViewProj, float4(worldCenter, 1.0));
    if (weight < 1.0 && prevClip.w > 1e-3)
    {
        float2 prevUv = float2(prevClip.x / prevClip.w * 0.5 + 0.5, 0.5 - prevClip.y / prevClip.w * 0.5);
#ifdef NOVA_FOG_ORTHOGRAPHIC
        // Parallel projection has w=1 everywhere. Changing the depth mapping invalidates the history on the CPU.
        float prevDepth = fp.projection.w + (1.0 - prevClip.z) * fp.projection.z;
#else
        float prevDepth = prevClip.w;
#endif
        float prevW = fogDepthToSlice(fp, prevDepth);
        if (all(prevUv >= 0.0) && all(prevUv <= 1.0) && prevDepth >= fp.range.x && prevW <= 1.0)
        {
            Texture3D<float4> history = p.history;
            float4 h = history.SampleLevel(p.samp, float3(prevUv, prevW), 0);
            current = lerp(h, current, weight);
        }
    }
    RWTexture3D<float4> output = p.output;
    output[id] = current;
}
