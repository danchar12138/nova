// Volumetric clouds: ray marches a cloud layer (flat slab between two altitudes) for every pixel whose ray crosses it before the scene surface.
// Density = weather map (coverage, type) x height profile x tiling shape noise eroded by detail noise; lighting = sun through the layer (6 light
// samples, Beer-Lambert with a multiple scattering approximation and a dual lobe Henyey-Greenstein phase) + sky ambient. The result is applied to
// the scene color: color * transmittance + scattered light, faded toward the sky with distance.
import nova.common;
import nova.envlight;

struct CloudParams
{
    float4 layer;   // base altitude (m), top altitude (m), coverage 0..1, extinction scale (1/m at density 1)
    float4 wind;    // direction x, z, speed (m/s), time (s)
    float4 light;   // sun scale, ambient scale, anisotropy g, powder strength
    float4 shape;   // shape scale (1/m), detail scale (1/m), erosion strength, cloud type (0 stratus .. 1 cumulus)
    float4 march;   // steps, light steps, max distance (m), fade distance (m)
    float4 cam;     // focal x, focal y, perspective, frame
    float4 misc;    // weather map scale (1/m), darkening (rain clouds), unused, unused
};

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

float remap01(float v, float lo, float hi)
{
    return saturate((v - lo) / max(hi - lo, 1e-5));
}

float henyey(float cosTheta, float g)
{
    float g2 = g * g;
    return (1.0 - g2) / (12.566370614 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 1e-4), 1.5));
}

float interleavedGradient(float2 pix, float frame)
{
    pix += 5.588238 * frame;
    return frac(52.9829189 * frac(0.06711056 * pix.x + 0.00583715 * pix.y));
}

/// Density in 1/m-independent units (0..1) at a point; `detailLod` 0 evaluates the erosion noise too.
float cloudDensity(CloudParams c, float3 pos, bool detailed)
{
    float h = (pos.y - c.layer.x) / max(c.layer.y - c.layer.x, 1.0);
    if (h <= 0.0 || h >= 1.0)
        return 0.0;
    float3 windOffset = float3(c.wind.x, 0, c.wind.y) * (c.wind.z * c.wind.w);
    float2 wuv = (pos.xz + windOffset.xz) * c.misc.x;
    float4 wm = p.weatherTex.SampleLevel(p.samp, wuv, 0);
    float coverage = c.layer.z;
    float cloudiness = saturate((wm.r - (1.0 - coverage)) * 3.2 + 0.35 * coverage * coverage);
    if (cloudiness <= 0.0)
        return 0.0;
    float type = saturate(lerp(c.shape.w, wm.g * 1.4 - 0.2, 0.35));
    // Height profile: rounded cumulus tops, flat stratus layers; thin clouds stay low.
    float hh = h / (0.25 + 0.75 * cloudiness);
    float bottom = smoothstep(0.0, 0.08 + 0.1 * (1.0 - type), h);
    float topStratus = 1.0 - smoothstep(0.1, 0.34, hh);
    float topCumulus = 1.0 - smoothstep(0.45, 1.0, hh);
    float heightGrad = bottom * lerp(topStratus, topCumulus, type);
    float3 sp = (pos + windOffset) * c.shape.x;
    float4 s = p.shapeTex.SampleLevel(p.samp, sp, 0);
    float fbm = dot(s.gba, float3(0.625, 0.25, 0.125));
    float shape = remap01(s.r, 1.0 - fbm * 0.9, 1.0);
    float d = shape * heightGrad * cloudiness;
    d = saturate(d * 1.6 - (1.0 - cloudiness) * 0.15);
    if (detailed && d > 0.0)
    {
        float3 dp = (pos + windOffset * 1.2) * c.shape.y;
        float3 det = p.detailTex.SampleLevel(p.samp, dp, 0).rgb;
        float erosion = dot(det, float3(0.625, 0.25, 0.125));
        d = saturate(remap01(d, erosion * c.shape.z * lerp(0.55, 1.0, h), 1.0));
    }
    return d;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> inputTex = p.input;
    float4 color = inputTex.Load(int3(id.xy, 0));
    CloudParams c = p.clouds[0];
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
    float phase = lerp(henyey(cosTheta, g), henyey(cosTheta, -0.3 * g), 0.3) * 12.566370614;   // 1 = isotropic
    EnvData e = p.env[0];
    float3 sky = e.present != 0 ? envIrradiance(e, float3(0, 1, 0)) : f.ambient.rgb * (1.0 / 3.14159265);
    float3 ambient = sky * c.light.y * (1.0 - c.misc.y * 0.4);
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
    float lightStep = (top - base) * 0.12 / float(max(lightSteps, 1));
    for (int i = 0; i < steps; i++)
    {
        float3 pos = origin + dir * t;
        float d = cloudDensity(c, pos, true);
        if (d > 0.002)
        {
            // Optical depth toward the sun (cheap shape only after the first samples).
            float tau = 0.0;
            for (int k = 1; k <= lightSteps; k++)
            {
                float3 lp = pos + sunDir * (lightStep * float(k) * float(k) * 0.6 + lightStep * 0.5);
                tau += cloudDensity(c, lp, k <= 2) * lightStep * float(k) * 1.2;
            }
            tau *= ext;
            float h = saturate((pos.y - base) / (top - base));
            // Multiple scattering approximation: octaves of lower extinction and a flatter phase.
            float3 sun = float3(0, 0, 0);
            float a = 1.0, b = 1.0, w = 1.0;
            float sunLight = 0.0;
            for (int o = 0; o < 4; o++)
            {
                float ph = lerp(1.0, phase, w);
                sunLight += a * exp(-tau * b) * ph;
                a *= 0.5; b *= 0.5; w *= 0.5;
            }
            float powder = lerp(1.0, saturate(1.0 - exp(-d * 6.0)) * 2.0, c.light.w);
            float3 Ls = sunColor * sunLight * powder * 0.25 + ambient * lerp(0.35, 1.0, h) * (1.0 - 0.5 * saturate(tau * 0.15));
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
