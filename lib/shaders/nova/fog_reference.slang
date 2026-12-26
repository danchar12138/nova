// Volumetric fog per-pixel diagnostic (playable, `renderer.fog.reference = true`): replaces the froxel volume with a brute force ray march per pixel. Every
// frame adds `fp.rt.z` stratified, randomly placed samples along the view ray (to the surface behind the pixel, or to the far end of the fog volume for
// the sky) and averages them with the earlier frames of a static camera, as a diagnostic alternative to froxel integration:
// single scattering of the sun, the sky, and the local lights with sampled visibility (one ray query per light sample toward a random point of the
// emitter, for the lights that cast shadows, none for the others), light extinction through global and local fog included. The fog is applied like fog_apply.
import nova.common;
import nova.mediumintegral;
import nova.envlight;
import nova.fogdata;
import nova.sampling;
import nova.rtscene;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<FogParams>> fog;
    DescriptorHandle<StructuredBuffer<float4>> volumes;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
    DescriptorHandle<Texture2D<float>> linearDepth;
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<RWTexture2D<float4>> accum;   // running mean of (scattered light, transmittance)
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

// Independent emitter integration. Sample the apparent horizontal angle,
// then the sine of elevation. The product of the two intervals is the
// solid-angle weight. Choose the axis furthest outside the footprint first
// so grazing samples concentrate on the visible part of a long rectangle.
float3 fogReferenceRect(FogParams fp, LightData l, float3 world, float3 V, float g,
                        RtScene sc, inout Rng rng)
{
    float3 delta = l.position - world;
    float signedH = -dot(delta, l.direction);
    if (signedH <= 0.0 && (l.flags & 1u) == 0u) return 0.0;
    float h = abs(signedH);
    if (h == 0.0 || l.halfWidth <= 0.0 || l.halfHeight <= 0.0) return 0.0;
    float2 center = float2(dot(delta, l.right), dot(delta, l.up));
    float2 halfSize = float2(l.halfWidth, l.halfHeight);
    float2 outside = abs(center) - halfSize;
    bool swapAxes = outside.y > outside.x;
    if (swapAxes) { center = center.yx; halfSize = halfSize.yx; }
    float2 lo = center - halfSize, hi = center + halfSize;
    float3 d;
    float weight;
    if (max(outside.x, outside.y) > max(halfSize.x, halfSize.y) || h > 4.0 * max(halfSize.x, halfSize.y))
    {
        // For a small angular footprint use uniform area to avoid loss of
        // precision in the difference between the angular endpoints.
        d = delta + l.right * ((nextFloat(rng) * 2.0 - 1.0) * l.halfWidth)
                  + l.up * ((nextFloat(rng) * 2.0 - 1.0) * l.halfHeight);
        weight = 4.0 * l.halfWidth * l.halfHeight * h / (dot(d, d) * length(d));
    }
    else
    {
        float a = atan2(lo.x, h), b = atan2(hi.x, h);
        float x = clamp(h * tan(lerp(a, b, nextFloat(rng))), lo.x, hi.x);
        float r2 = h * h + x * x;
        float s0 = lo.y * rsqrt(r2 + lo.y * lo.y), s1 = hi.y * rsqrt(r2 + hi.y * hi.y);
        float s = lerp(s0, s1, nextFloat(rng));
        float y = clamp(s * sqrt(r2 / max(1.0 - s * s, 1e-15)), lo.y, hi.y);
        d = -signedH * l.direction + l.right * (swapAxes ? y : x) + l.up * (swapAxes ? x : y);
        weight = (b - a) * (s1 - s0);
    }
    float dist = length(d);
    float3 dir = d / dist;
    if ((l.flags & 2u) != 0u && dist > 2e-2 && occludedMask(sc, world, dir, dist - 2e-2, 2u, rng)) return 0.0;
    return l.color * weight * hgPhase(g, dot(dir, V)) * fogIncidentTransmittance(fp, p.volumes, world, dir, dist, false);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    FogParams fp = p.fog[0];
    FrameData f = p.frame[0];
    EnvData env = p.env[0];
    Texture2D<float4> inputTex = p.input;
    Texture2D<float> depthTex = p.linearDepth;
    float4 color = inputTex.Load(int3(id.xy, 0));
    float d = depthTex.Load(int3(id.xy, 0));
    bool sky = d <= 0.0;
    if (sky && fp.view.z < 0.5)
    {
        p.output[id.xy] = color;
        return;
    }
    float tEnd = sky ? fp.range.y : min(d, fp.range.y);
    float3x3 R = (float3x3)f.view;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float3 ray = fogViewRay(uv, fp);
    float3 origin = f.cameraPosition.xyz + mul(fogViewOrigin(uv, fp), R);
    float3 V = normalize(mul(ray, R));
    float rayLength = length(ray);
    float g = fp.medium.w;
    uint steps = uint(fp.rt.z);
    uint count = uint(fp.rt.w + 0.5);
    Rng rng = makeRng(id.xy, count * 977u + 5u);
    RtScene sc;
    sc.instances = p.instances;
    sc.materials = p.materials;
    sc.lights = p.lights;
    sc.env = p.env;
    sc.tlas = p.tlas;
    sc.linearClamp = p.linearClamp;

    float3 ambient = (f.ambient.rgb + f.ambientGround.rgb) * (0.5 / kFogPi);
    if (env.present != 0)
        ambient += 0.5 * (envIrradiance(env, float3(0, 1, 0)) + envIrradiance(env, float3(0, -1, 0)));
    ambient *= fp.albedo.w;

    float3 light = float3(0, 0, 0);
    float opticalDepth = 0.0;
    float transmittance = 1.0;
    float dt = max(0.0, tEnd - fp.projection.w) / float(steps);
    for (uint i = 0; i < steps; i++)
    {
        float t0 = fp.projection.w + dt * float(i);
        float depth = t0 + dt * nextFloat(rng);
        float3 world = origin + mul(ray * depth, R);
        float3 sigmaS;
        float sigmaT = fogMediumAt(fp, p.volumes, world, sigmaS);
        float segment = dt * rayLength;
        if (any(sigmaS > 0.0))
        {
            float3 Ls = ambient;
            if (f.sunRadiance.w > 0.0)
            {
                float3 axis = f.sunDirection.xyz;
                float cosMax = cos(max(f.sunDirection.w, 1e-4));
                float3 tg, bt;
                orthonormalBasis(axis, tg, bt);
                float cosT = 1.0 - nextFloat(rng) * (1.0 - cosMax);
                float sinT = sqrt(max(0.0, 1.0 - cosT * cosT));
                float phi = 2.0 * kFogPi * nextFloat(rng);
                float3 l = normalize(tg * (sinT * cos(phi)) + bt * (sinT * sin(phi)) + axis * cosT);
                float vis = 1.0;
                if ((uint(fp.rt.x) & kFogRtSun) != 0u && occludedMask(sc, world, l, 1e6, 2u, rng)) vis = 0.0;
                Ls += f.sunRadiance.rgb * hgPhase(g, dot(l, V)) * vis * fp.range.w * fogIncidentTransmittance(fp, p.volumes, world, l, 1e30, true);
            }
            for (uint li = 0; li < f.lightCount; li++)
            {
                LightData l = p.lights[li];
                if (l.type == 3)
                {
                    Ls += fogReferenceRect(fp, l, world, V, g, sc, rng);
                    continue;
                }
                float3 toLight;
                float dist;
                float3 term = fogLocalLight(fp, p.volumes, l, world, V, g, toLight, dist);
                if (!any(term > 0.0))
                    continue;
                if (l.type != 2 && (l.flags & 2u) != 0u)
                {
                    float3 target = l.position;
                    if (l.radius > 0.0)
                    {
                        float3 dd = float3(nextFloat(rng), nextFloat(rng), nextFloat(rng)) * 2.0 - 1.0;
                        target += (dot(dd, dd) > 1.0 ? normalize(dd) : dd) * l.radius;
                    }
                    float3 toTarget = target - world;
                    float len = length(toTarget);
                    if (len > 2e-2 && occludedMask(sc, world, toTarget / len, len - 2e-2, 2u, rng))
                        continue;
                }
                Ls += term;
            }
            // Integral of the scattered light over the segment with the extinction applied inside it (the same closed form the froxel integration uses).
            float3 sint = (sigmaS * Ls) * mediumSegmentIntegral(sigmaT, segment);
            light += transmittance * sint;
        }
        opticalDepth += sigmaT * segment;
        transmittance = exp(-opticalDepth);
    }

    float4 fresh = float4(light, transmittance);
    RWTexture2D<float4> accum = p.accum;
    float4 mean = count == 0 ? fresh : lerp(accum[id.xy], fresh, 1.0 / float(count + 1));
    accum[id.xy] = mean;
    float exposure = sceneExposure(f, p.exposureState);
    color.rgb = color.rgb * mean.a + mean.rgb * exposure;
    p.output[id.xy] = color;
}
