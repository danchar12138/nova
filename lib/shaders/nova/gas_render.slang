// Gas volume rendering: ray marches the simulation grid (box in the world) per pixel. Hot cells emit blackbody-like light (fire, explosions),
// smoke scatters the sun (with 5 shadow samples toward the sun) and the sky ambient. Applied to the scene color as color * transmittance + radiance.
import nova.common;
import nova.envlight;

struct GasParams
{
    float4 boxMin;     // xyz world min corner, w extinction of smoke density 1 (1/m)
    float4 boxSize;    // xyz world size (m), w grid resolution
    float4 smoke;      // rgb smoke albedo, w emission scale (radiance of fire at temperature 1, scene units)
    float4 view;       // focal x, focal y, perspective, steps
    float4 light;      // sun scale, ambient scale, shadow density scale, fire extinction
    float4 fire;       // fuel opacity scale, temperature cutoff, flicker, unused
};

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<GasParams>> gas;
    DescriptorHandle<Texture3D<float4>> scalar;
    DescriptorHandle<Texture2D<float>> linearDepth;
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<SamplerState> samp;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

float3 fireColor(float t)
{
    t = saturate(t);
    float3 c = lerp(float3(0.9, 0.12, 0.01), float3(1.0, 0.45, 0.08), smoothstep(0.1, 0.5, t));
    c = lerp(c, float3(1.0, 0.82, 0.55), smoothstep(0.5, 1.0, t));
    return c * (t * t * 4.0 + 0.05);
}

bool intersectBox(float3 o, float3 d, float3 lo, float3 hi, out float t0, out float t1)
{
    float3 inv = 1.0 / (abs(d) < 1e-6 ? float3(1e-6, 1e-6, 1e-6) * sign(d + 1e-9) : d);
    float3 a = (lo - o) * inv, b = (hi - o) * inv;
    float3 tmin = min(a, b), tmax = max(a, b);
    t0 = max(max(tmin.x, tmin.y), max(tmin.z, 0.0));
    t1 = min(min(tmax.x, tmax.y), tmax.z);
    return t1 > t0;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> inputTex = p.input;
    float4 color = inputTex.Load(int3(id.xy, 0));
    GasParams g = p.gas[0];
    FrameData f = p.frame[0];
    float2 ndc = (float2(id.xy) + 0.5) / float2(p.size) * float2(2, -2) + float2(-1, 1);
    float3 dirView = normalize(float3(ndc.x / g.view.x, ndc.y / g.view.y, -1.0));
    float3 d = normalize(mul(dirView, (float3x3)f.view));
    float3 o = f.cameraPosition.xyz;
    float3 lo = g.boxMin.xyz, hi = g.boxMin.xyz + g.boxSize.xyz;
    float t0, t1;
    if (!intersectBox(o, d, lo, hi, t0, t1))
    {
        p.output[id.xy] = color;
        return;
    }
    Texture2D<float> depthTex = p.linearDepth;
    float sceneDepth = depthTex.Load(int3(id.xy, 0));
    float tScene = sceneDepth > 0.0 ? sceneDepth / max(-dirView.z, 1e-3) : 1e30;
    t1 = min(t1, tScene);
    if (t1 <= t0)
    {
        p.output[id.xy] = color;
        return;
    }
    float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;
    EnvData e = p.env[0];
    float3 sky = e.present != 0 ? envIrradiance(e, float3(0, 1, 0)) : f.ambient.rgb * (1.0 / 3.14159265);
    float3 sunDir = f.sunDirection.xyz;
    float3 sunRad = f.sunRadiance.rgb * g.light.x;
    int steps = int(g.view.w);
    float dt = (t1 - t0) / float(steps);
    float jitter = frac(52.9829189 * frac(0.06711056 * float(id.x) + 0.00583715 * float(id.y) + 5.588238 * float(f.frameIndex % 64)));
    float t = t0 + dt * jitter;
    float transmittance = 1.0;
    float3 radiance = float3(0, 0, 0);
    float extinction = g.boxMin.w;
    float3 invSize = 1.0 / g.boxSize.xyz;
    float shadowStep = length(g.boxSize.xyz) * 0.06;
    for (int i = 0; i < steps; i++)
    {
        float3 pos = o + d * t;
        float3 uvw = (pos - lo) * invSize;
        float4 s = p.scalar.SampleLevel(p.samp, uvw, 0);
        float smokeD = s.x;
        float heat = saturate(s.y - g.fire.y) / max(1.0 - g.fire.y, 1e-3);
        float sigmaSmoke = smokeD * extinction;
        float sigmaFire = (heat * 1.5 + s.z * g.fire.x) * g.light.w;
        float sigma = sigmaSmoke + sigmaFire;
        if (sigma > 1e-4)
        {
            // Light: sun shadow through the smoke itself, ambient from the sky.
            float tau = 0.0;
            for (int k = 1; k <= 5; k++)
            {
                float3 sp = (pos + sunDir * (shadowStep * float(k)) - lo) * invSize;
                if (any(sp < 0.0) || any(sp > 1.0))
                    break;
                tau += p.scalar.SampleLevel(p.samp, sp, 0).x;
            }
            float shadow = exp(-tau * extinction * shadowStep * g.light.z);
            float3 Ls = g.smoke.rgb * (sunRad * (shadow * 0.25) + sky * g.light.y * 0.9);
            float stepT = exp(-sigma * dt);
            // Scattered light of the smoke weighted by its share of the extinction; the fire emits on its own (independent of the opacity).
            float smokeShare = sigmaSmoke / max(sigma, 1e-4);
            radiance += transmittance * (Ls * smokeShare + fireColor(heat) * 0.1 * (1.0 - smokeShare)) * (1.0 - stepT);
            radiance += transmittance * fireColor(heat) * g.smoke.w * dt * heat;
            transmittance *= stepT;
            if (transmittance < 0.01)
                break;
        }
        t += dt;
    }
    color.rgb = color.rgb * transmittance + radiance * exposure;
    p.output[id.xy] = color;
}
