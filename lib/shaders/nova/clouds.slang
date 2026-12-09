// Volumetric clouds: ray marches a cloud layer (flat slab between two altitudes) for every pixel whose ray crosses it before the scene surface.
// Density = weather map (coverage, type) x height profile x tiling shape noise eroded by detail noise; lighting = sun through the layer (6 light
// samples, Beer-Lambert with a multiple scattering approximation and a dual lobe Henyey-Greenstein phase) + sky ambient. The result is applied to
// the scene color: color * transmittance + scattered light, faded toward the sky with distance.
import nova.common;
import nova.envlight;
import nova.cloudcommon;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<CloudParams>> clouds;
    DescriptorHandle<Texture3D<float4>> shapeTex;
    DescriptorHandle<Texture3D<float4>> detailTex;
    DescriptorHandle<Texture3D<float4>> msTex;
    DescriptorHandle<Texture2D<float4>> weatherTex;
    DescriptorHandle<Texture2D<float>> linearDepth;
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<SamplerState> samp;   // linear, repeat
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> inputTex = p.input;
    float4 color = inputTex.Load(int3(id.xy, 0));
    CloudParams c = p.clouds[0];
    CloudTex tex;
    tex.shape = p.shapeTex; tex.detail = p.detailTex; tex.weather = p.weatherTex; tex.samp = p.samp;
    FrameData f = p.frame[0];
    float2 ndc = (float2(id.xy) + 0.5) / float2(p.size) * float2(2, -2) + float2(-1, 1);
    float3 dirView = normalize(float3(ndc.x / c.cam.x, ndc.y / c.cam.y, -1.0));
    float3 dir = normalize(mul(dirView, (float3x3)f.view));
    float3 origin = f.cameraPosition.xyz;
    float base = c.layer.x, top = c.layer.y;
    Texture2D<float> depthTex = p.linearDepth;
    float sceneDepth = depthTex.Load(int3(id.xy, 0));
    float maxDist = c.march.z;
    float tScene = sceneDepth > 0.0 ? sceneDepth / max(-dirView.z, 1e-3) : 1e30;

    float t0, t1;
    if (origin.y < base)
    {
        if (dir.y <= 1e-4) { p.output[id.xy] = color; return; }
        t0 = (base - origin.y) / dir.y;
        t1 = (top - origin.y) / dir.y;
    }
    else if (origin.y > top)
    {
        if (dir.y >= -1e-4) { p.output[id.xy] = color; return; }
        t0 = (top - origin.y) / dir.y;
        t1 = (base - origin.y) / dir.y;
    }
    else
    {
        t0 = 0.0;
        t1 = dir.y > 1e-4 ? (top - origin.y) / dir.y : (dir.y < -1e-4 ? (base - origin.y) / dir.y : maxDist);
    }
    t1 = min(min(t1, t0 + maxDist), tScene);
    if (t0 >= t1 || t0 > maxDist)
    {
        p.output[id.xy] = color;
        return;
    }

    float3 sunDir = f.sunDirection.xyz;
    float3 sunColor = f.sunRadiance.rgb * c.light.x * (1.0 - c.misc.y * 0.75);
    float cosTheta = dot(dir, sunDir);
    float g = c.light.z;
    float phase0 = lerp(henyey(cosTheta, g), henyey(cosTheta, -0.3 * g), 0.3);
    // The phase function of every octave only depends on the view and sun directions: once per pixel, not per sample.
    int octaves = clamp(int(c.ms.w), 1, 8);
    float octavePhase[8];
    {
        float oc = 1.0;
        for (int o = 0; o < 8; o++)
        {
            octavePhase[o] = o == 0 ? phase0 : henyey(cosTheta, g * oc);
            oc *= c.ms.z;
        }
    }
    EnvData e = p.env[0];
    CloudSky sky = cloudSkyPrepare(c, f, e, sunDir);
    // The light cache (cloud_light_source.slang): multiple scattered light on a grid around the camera, a texture of the effect.
    Texture3D<float4> msTex = p.msTex;
    float msGain = c.grid.y;
    float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;

    int msFrom = max(int(c.grid.z), 1);
    int diag = int(c.grid.w);
    float sunOn = (diag & 1) != 0 ? 0.0 : 1.0, envOn = (diag & 2) != 0 ? 0.0 : 1.0;
    int steps = int(c.march.x);
    int lightSteps = int(c.march.y);
    float span = t1 - t0;
    float dt = span / float(steps);
    float jitter = interleavedGradient(float2(id.xy), c.cam.w);
    float t = t0 + dt * jitter;
    float ext = c.layer.w;
    float transmittance = 1.0;
    float3 scattered = float3(0, 0, 0);
    float distanceWeight = 0.0, weightSum = 0.0;
    for (int i = 0; i < steps; i++)
    {
        float3 pos = origin + dir * t;
        float d = cloudDensity(c, tex, pos, true);
        if (d > 0.002)
        {
            float tau = cloudSunDepth(c, tex, pos, sunDir, lightSteps);
            // Sun: the first order is the single scattering; the octaves (each with less extinction, a flatter phase function and less energy)
            // approximate the higher orders, except where the light cache holds them (msw = 1): there it is the cached light instead.
            float msw = 0.0;
            float3 cached = float3(0, 0, 0);
            if (msGain > 0.0)
            {
                msw = msWindowWeight(c, origin, pos);
                if (msw > 0.0)
                {
                    float3 uvw = float3(pos.x / (c.grid.x * float(kMsXZ)), (pos.y - base) / (top - base), pos.z / (c.grid.x * float(kMsXZ)));
                    cached = msTex.SampleLevel(p.samp, uvw, 0).rgb * (msGain * msw);
                }
            }
            float sunLight = octavePhase[0] * exp(-tau);
            float oa = c.ms.x, ob = c.ms.y;
            for (int o = 1; o < octaves; o++)
            {
                sunLight += (o >= msFrom ? 1.0 - msw : 1.0) * oa * exp(-tau * ob) * octavePhase[o];
                oa *= c.ms.x; ob *= c.ms.y;
            }
            float powder = lerp(1.0, saturate(1.0 - exp(-d * 6.0)) * 2.0, c.misc.w);
            float3 ambient = cloudAmbient(c, tex, sky, pos, c.amb.x);
            float3 Ls = (sunColor * sunOn + sky.glow * envOn) * sunLight * powder + ambient * envOn + cached * sunOn;
            float sigma = d * ext;
            float stepT = exp(-sigma * dt);
            scattered += transmittance * Ls * (1.0 - stepT);
            distanceWeight += t * transmittance * (1.0 - stepT);
            weightSum += transmittance * (1.0 - stepT);
            transmittance *= stepT;
            if (transmittance < 0.01)
                break;
        }
        t += dt;
    }
    float avgDist = weightSum > 1e-5 ? distanceWeight / weightSum : t0;
    float fade = exp(-avgDist / max(c.march.w, 1.0));
    float alpha = (1.0 - transmittance) * fade;
    color.rgb = color.rgb * (1.0 - alpha) + scattered * fade * exposure;
    p.output[id.xy] = color;
}
