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
    float3 skyUp = e.present != 0 ? envIrradiance(e, float3(0, 1, 0)) : f.ambient.rgb * (1.0 / 3.14159265);
    // Sky radiance in four elevation bands of equal solid angle weight (prefiltered taps around the sky): the clouds scatter the sky from every
    // direction, and the directions near the horizon are blocked by the cloud mass itself, so each band is attenuated by its own path length through
    // the layer in the march below.
    float3 skyBand[4];
    static const float kBandY[4] = { 0.06, 0.235, 0.5, 0.82 };
    static const float kBandW[4] = { 0.12, 0.23, 0.30, 0.35 };
    static const int kBandTaps[4] = { 4, 4, 3, 3 };
    for (int b = 0; b < 4; b++)
    {
        skyBand[b] = skyUp;
        if (e.present != 0)
        {
            float y = kBandY[b];
            float r = sqrt(max(0.0, 1.0 - y * y));
            float3 sum = float3(0, 0, 0);
            for (int i = 0; i < kBandTaps[b]; i++)
            {
                float a = 6.2831853 * (float(i) + 0.37 * float(b)) / float(kBandTaps[b]);
                sum += envSpecular(e, float3(r * cos(a), y, r * sin(a)), 0.6);
            }
            skyBand[b] = sum / float(kBandTaps[b]);
        }
    }
    float ambientScale = c.light.y * (1.0 - c.misc.y * 0.4);
    // The glow of the sky around the sun is a bright, narrow light source of its own that the clouds scatter forward (phase function, same attenuation
    // as the sun): it is added to the sun term as a disc of c.amb.z steradians with the radiance of the sky toward the sun.
    float3 glowColor = float3(0, 0, 0);
    if (e.present != 0)
        glowColor = envSpecular(e, normalize(float3(sunDir.x, max(sunDir.y, 0.02), sunDir.z)), 0.45) * c.amb.z * ambientScale;
    // Light the ground sends back up: the sun and the sky on a diffuse ground of albedo c.misc.z.
    float3 groundRadiance = c.misc.z * (f.sunRadiance.rgb * c.light.x * max(sunDir.y, 0.0) * (1.0 / 3.14159265) + skyUp);
    float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;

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
            // Optical depth toward the sun: cubically growing segments out to the end of the layer along the sun ray (at most 20 km: a low sun
            // shines through tens of kilometers of cloud), the first two with the detail noise.
            float tau = 0.0;
            float reach = min(sunDir.y > 1e-3 ? (top - pos.y) / sunDir.y : 20000.0, 20000.0);
            float edgePrev = 0.0;
            for (int k = 1; k <= lightSteps; k++)
            {
                float kf = float(k) / float(lightSteps);
                float edge = reach * kf * kf * kf;
                float3 lp = pos + sunDir * (0.5 * (edge + edgePrev));
                tau += cloudDensity(c, tex, lp, k <= 2) * (edge - edgePrev);
                edgePrev = edge;
            }
            tau *= ext;
            float h = saturate((pos.y - base) / (top - base));
            // Sun: multiple scattering as octaves (each with less extinction, a flatter phase function and less energy; the first is the single
            // scattering), then the powder term that darkens thin edges toward the sun.
            float sunLight = 0.0;
            float oa = 1.0, ob = 1.0;
            for (int o = 0; o < octaves; o++)
            {
                sunLight += oa * exp(-tau * ob) * octavePhase[o];
                oa *= c.ms.x; ob *= c.ms.y;
            }
            float powder = lerp(1.0, saturate(1.0 - exp(-d * 6.0)) * 2.0, c.misc.w);
            // Sky and ground: the optical depth up to the top of the layer and down to its base (two coarse taps and one) shades the two hemispheres;
            // the light that gets through the cloud is partly scattered on the way in, so it is attenuated less than Beer-Lambert says.
            float upLen = top - pos.y, downLen = pos.y - base;
            float tauUp = (cloudDensity(c, tex, pos + float3(0, upLen * 0.25, 0), false) * 0.5 + cloudDensity(c, tex, pos + float3(0, upLen * 0.7, 0), false) * 0.5) * upLen * ext;
            float tauDown = cloudDensity(c, tex, pos - float3(0, downLen * 0.5, 0), false) * downLen * ext;
            float3 skyLight = float3(0, 0, 0);
            for (int b = 0; b < 4; b++)
                skyLight += skyBand[b] * (kBandW[b] * (c.amb.x + (1.0 - c.amb.x) * exp(-tauUp * c.amb.y / kBandY[b])));
            float visDown = c.amb.x + (1.0 - c.amb.x) * exp(-tauDown * c.amb.y / 0.5);
            float3 ambient = 0.5 * ambientScale * (skyLight + groundRadiance * visDown);
            float3 Ls = (sunColor + glowColor) * sunLight * powder + ambient;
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
