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
    DescriptorHandle<Texture3D<float4>> dirSunTex;
    DescriptorHandle<Texture3D<float4>> dirEnvTex;
    DescriptorHandle<Texture2D<float4>> weatherTex;
    DescriptorHandle<Texture2D<float>> linearDepth;
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<StructuredBuffer<CloudSky>> sky;
    DescriptorHandle<SamplerState> samp;   // linear, repeat
    DescriptorHandle<Texture2D<float4>> reduced;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

bool cloudSegment(CloudParams c, FrameData f, float2 uv, out float3 dir, out float depthFactor, out float t0, out float t1)
{
    float2 ndc = uv * float2(2, -2) + float2(-1, 1);
    float3 dirView = normalize(float3(ndc.x / c.cam.x, ndc.y / c.cam.y, -1.0));
    dir = normalize(mul(dirView, (float3x3)f.view));
    depthFactor = rcp(max(-dirView.z, 1e-3));
    float altitude = f.cameraPosition.y;
    float base = c.layer.x, top = c.layer.y;
    float maxDist = c.march.z;
    t0 = t1 = 0.0;
    if (altitude < base)
    {
        if (dir.y <= 1e-4) return false;
        t0 = (base - altitude) / dir.y;
        t1 = (top - altitude) / dir.y;
    }
    else if (altitude > top)
    {
        if (dir.y >= -1e-4) return false;
        t0 = (top - altitude) / dir.y;
        t1 = (base - altitude) / dir.y;
    }
    else
    {
        t1 = dir.y > 1e-4 ? (top - altitude) / dir.y : (dir.y < -1e-4 ? (base - altitude) / dir.y : maxDist);
    }
    t1 = min(t1, t0 + maxDist);
    return t0 < t1 && t0 <= maxDist;
}

float4 cloudMarch(CloudParams c, FrameData f, float3 dir, float t0, float t1, float2 pixel)
{
    CloudTex tex;
    tex.shape = p.shapeTex; tex.detail = p.detailTex; tex.weather = p.weatherTex; tex.samp = p.samp;
    float3 origin = f.cameraPosition.xyz;
    float base = c.layer.x, top = c.layer.y;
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
    CloudSky sky = p.sky[0];
    // The light cache (cloud_light_source.slang): multiple scattered light on a grid around the camera, a texture of the effect.
    Texture3D<float4> msTex = p.msTex;
    Texture3D<float4> dirSunTex = p.dirSunTex;
    Texture3D<float4> dirEnvTex = p.dirEnvTex;
    float msGain = c.grid.y;
    float skyGain = c.grid2.x;
    // The cached sky and ground light are scalars: their colours are the (luminance normalised) mean of the sky bands and the ground light.
    float3 skyTint = float3(0, 0, 0);
    for (int b = 0; b < 4; b++)
        skyTint += kBandW[b] * sky.band[b];
    skyTint /= max(dot(skyTint, kLum), 1e-6);
    float3 groundTint = sky.ground / max(dot(sky.ground, kLum), 1e-6);
    float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;

    int msFrom = max(int(c.grid.z), 1);
    int diag = int(c.grid.w);
    float sunOn = (diag & 1) != 0 ? 0.0 : 1.0, envOn = (diag & 2) != 0 ? 0.0 : 1.0;
    int steps = int(c.march.x);
    int lightSteps = int(c.march.y);
    float span = t1 - t0;
    float dt = span / float(steps);
    float jitter = interleavedGradient(pixel, c.cam.w);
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
            float3 cachedSun = float3(0, 0, 0), cachedEnv = float3(0, 0, 0);
            float share = c.amb.x;
            if (msGain > 0.0 || skyGain > 0.0)
            {
                msw = msWindowWeight(c, origin, pos);
                if (msw > 0.0)
                {
                    float3 uvw = float3(pos.x / (c.grid.x * float(kMsXZ)), (pos.y - base) / (top - base), pos.z / (c.grid.x * float(kMsXZ)));
                    float3 j = msTex.SampleLevel(p.samp, uvw, 0).rgb;
                    // Direction: the light moves down the gradient of J, so the radiance toward the eye is J (1 + R . dir) (cloud_light_grad.slang).
                    float modSun = 1.0, modEnv = 1.0;
                    if (c.grid2.z != 0.0)
                    {
                        modSun = clamp(1.0 + dot(dirSunTex.SampleLevel(p.samp, uvw, 0).xyz, dir), 0.15, 3.0);
                        modEnv = clamp(1.0 + dot(dirEnvTex.SampleLevel(p.samp, uvw, 0).xyz, dir), 0.15, 3.0);
                    }
                    cachedSun = sunColor * (j.x * msGain * msw * modSun);
                    if (skyGain > 0.0)
                    {
                        cachedEnv = (j.y * skyTint + j.z * groundTint) * (skyGain * msw * modEnv);
                        share = lerp(c.amb.x, c.grid2.y, msw);
                    }
                }
            }
            float sunLight = octavePhase[0] * exp(-tau);
            float oa = c.ms.x, ob = c.ms.y;
            for (int o = 1; o < octaves; o++)
            {
                sunLight += (msGain > 0.0 && o >= msFrom ? 1.0 - msw : 1.0) * oa * exp(-tau * ob) * octavePhase[o];
                oa *= c.ms.x; ob *= c.ms.y;
            }
            float powder = lerp(1.0, saturate(1.0 - exp(-d * 6.0)) * 2.0, c.misc.w);
            float3 ambient = cloudAmbient(c, tex, sky, pos, share);
            float3 Ls = (sunColor * sunOn + sky.glow * envOn) * sunLight * powder + (ambient + cachedEnv) * envOn + cachedSun * sunOn;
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
    return float4(scattered * fade * exposure, (1.0 - transmittance) * fade);
}

float4 compositeClouds(float4 color, float4 cloud)
{
    return float4(color.rgb * (1.0 - cloud.a) + cloud.rgb, color.a);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    CloudParams c = p.clouds[0];
    FrameData f = p.frame[0];
    float3 dir;
    float depthFactor, t0, t1;
    bool intersects = cloudSegment(c, f, uv, dir, depthFactor, t0, t1);
#ifdef NOVA_CLOUD_REDUCED
    // Integrate the entire layer. The full-resolution pass clips against scene geometry.
    p.output[id.xy] = intersects ? cloudMarch(c, f, dir, t0, t1, float2(id.xy)) : float4(0, 0, 0, 0);
#else
    Texture2D<float4> inputTex = p.input;
    float4 color = inputTex.Load(int3(id.xy, 0));
    Texture2D<float> depthTex = p.linearDepth;
    float depth = depthTex.Load(int3(id.xy, 0));
    float tScene = depth > 0.0 ? depth * depthFactor : 1e30;
    if (!intersects || tScene <= t0)
    {
        p.output[id.xy] = color;
        return;
    }
    float4 cloud;
#ifdef NOVA_CLOUD_COMPOSITE
    if (tScene >= t1)
    {
        Texture2D<float4> reduced = p.reduced;
        uint width, height;
        reduced.GetDimensions(width, height);
        float2 halfTexel = 0.5 / float2(width, height);
        cloud = reduced.SampleLevel(p.samp, clamp(uv, halfTexel, 1.0 - halfTexel), 0);
    }
    else
#endif
    {
        // Intersections inside the layer need a march to the exact surface depth.
        cloud = cloudMarch(c, f, dir, t0, min(t1, tScene), float2(id.xy));
    }
    p.output[id.xy] = compositeClouds(color, cloud);
#endif
}
