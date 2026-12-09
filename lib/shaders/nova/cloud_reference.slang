// Volumetric cloud ground truth (offline, `VolumetricClouds.reference = true`): a Monte Carlo volume path tracer for the same density field and the
// same light sources as the cloud march (clouds.slang): the sun (a delta light, transmittance by ratio tracking), the sky and a diffuse ground
// (uniform sphere sampling of their radiance), single scattering albedo 1, the dual lobe Henyey-Greenstein phase, delta tracking for the distances,
// every scattering order up to `kMaxBounces`. Per frame and pixel `paths` paths are added to a running mean over the frames of a static camera.
import nova.common;
import nova.envlight;
import nova.cloudcommon;
import nova.sampling;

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
    DescriptorHandle<RWTexture2D<float4>> accum;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<SamplerState> samp;
    uint2 size;
    uint count;    // frames already in the mean
    uint paths;    // paths per pixel and frame
};
ConstantBuffer<Params> p : register(b0);

static const uint kMaxBounces = 48u;
static const float kFar = 30000.0;

float phaseMix(float cosTheta, float g)
{
    return lerp(henyey(cosTheta, g), henyey(cosTheta, -0.3 * g), 0.3);
}

// Cosine of the angle to the incoming direction for the Henyey-Greenstein lobe of anisotropy g.
float sampleHg(float g, float u)
{
    if (abs(g) < 1e-3)
        return 1.0 - 2.0 * u;
    float s = (1.0 - g * g) / (1.0 - g + 2.0 * g * u);
    return (1.0 + g * g - s * s) / (2.0 * g);
}

float3 samplePhase(float3 dir, float g, inout Rng rng)
{
    float u = nextFloat(rng);
    float gg = u < 0.7 ? g : -0.3 * g;
    float c = clamp(sampleHg(gg, nextFloat(rng)), -1.0, 1.0);
    float s = sqrt(max(0.0, 1.0 - c * c));
    float phi = 6.28318530718 * nextFloat(rng);
    float3 t, b;
    orthonormalBasis(dir, t, b);
    return normalize(t * (s * cos(phi)) + b * (s * sin(phi)) + dir * c);
}

float slabExit(float3 pos, float3 dir, float base, float top, float cap)
{
    float t = cap;
    if (dir.y > 1e-4)
        t = (top - pos.y) / dir.y;
    else if (dir.y < -1e-4)
        t = (base - pos.y) / dir.y;
    return min(max(t, 0.0), cap);
}

// Transmittance along a ray through the layer by ratio tracking (unbiased).
float ratioTrack(CloudParams c, CloudTex tx, float3 pos, float3 dir, float tEnd, inout Rng rng)
{
    float T = 1.0;
    float t = 0.0;
    for (uint i = 0; i < 512u; i++)
    {
        t += -log(max(1.0 - nextFloat(rng), 1e-7)) / c.layer.w;
        if (t >= tEnd)
            break;
        T *= 1.0 - cloudDensity(c, tx, pos + dir * t, true);
        if (T < 1e-3)
            return 0.0;
    }
    return T;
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
    CloudTex tex;
    tex.shape = p.shapeTex; tex.detail = p.detailTex; tex.weather = p.weatherTex; tex.samp = p.samp;
    FrameData f = p.frame[0];
    float2 ndc = (float2(id.xy) + 0.5) / float2(p.size) * float2(2, -2) + float2(-1, 1);
    float3 dirView = normalize(float3(ndc.x / c.cam.x, ndc.y / c.cam.y, -1.0));
    float3 dir0 = normalize(mul(dirView, (float3x3)f.view));
    float3 origin = f.cameraPosition.xyz;
    float base = c.layer.x, top = c.layer.y;
    Texture2D<float> depthTex = p.linearDepth;
    float sceneDepth = depthTex.Load(int3(id.xy, 0));
    float maxDist = c.march.z;
    float tScene = sceneDepth > 0.0 ? sceneDepth / max(-dirView.z, 1e-3) : 1e30;

    float t0, t1;
    bool hit = true;
    if (origin.y < base)
    {
        if (dir0.y <= 1e-4) hit = false;
        t0 = (base - origin.y) / dir0.y;
        t1 = (top - origin.y) / dir0.y;
    }
    else if (origin.y > top)
    {
        if (dir0.y >= -1e-4) hit = false;
        t0 = (top - origin.y) / dir0.y;
        t1 = (base - origin.y) / dir0.y;
    }
    else
    {
        t0 = 0.0;
        t1 = dir0.y > 1e-4 ? (top - origin.y) / dir0.y : (dir0.y < -1e-4 ? (base - origin.y) / dir0.y : maxDist);
    }
    t1 = min(min(t1, t0 + maxDist), tScene);
    if (t0 >= t1 || t0 > maxDist)
        hit = false;

    float3 sunDir = f.sunDirection.xyz;
    float3 sunColor = f.sunRadiance.rgb * c.light.x * (1.0 - c.misc.y * 0.75);
    float g = c.light.z;
    EnvData e = p.env[0];
    float3 skyUp = e.present != 0 ? envIrradiance(e, float3(0, 1, 0)) : f.ambient.rgb * (1.0 / 3.14159265);
    float ambientScale = c.light.y * (1.0 - c.misc.y * 0.4);
    float3 groundRadiance = c.misc.z * (f.sunRadiance.rgb * c.light.x * max(sunDir.y, 0.0) * (1.0 / 3.14159265) + skyUp);
    float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;

    Rng rng = makeRng(id.xy, p.count * 7919u + 3u);
    float3 Lsum = float3(0, 0, 0);
    float Tsum = 0.0;
    uint paths = max(p.paths, 1u);
    for (uint pathIndex = 0; pathIndex < paths; pathIndex++)
    {
        if (!hit)
        {
            Tsum += 1.0;
            continue;
        }
        float3 o = origin + dir0 * t0;
        float3 dir = dir0;
        float tcur = 0.0;
        float tend = t1 - t0;
        bool primary = true;
        bool transmitted = true;
        uint maxBounces = min(uint(c.light.w), kMaxBounces);
        for (uint bounce = 0; bounce <= maxBounces; bounce++)
        {
            // Delta tracking to the next real collision.
            bool collided = false;
            float3 pos = o;
            for (uint step = 0; step < 4096u; step++)
            {
                tcur += -log(max(1.0 - nextFloat(rng), 1e-7)) / c.layer.w;
                if (tcur >= tend)
                    break;
                pos = o + dir * tcur;
                if (nextFloat(rng) < cloudDensity(c, tex, pos, true))
                {
                    collided = true;
                    break;
                }
            }
            if (!collided)
                break;   // escaped through the layer
            if (primary)
            {
                transmitted = false;
                primary = false;
            }
            // Next event estimation: the sun, then one direction of the sky and the ground.
            if (sunDir.y > 0.0 && (int(c.grid.w) & 1) == 0)
            {
                float tSun = slabExit(pos, sunDir, base, top, kFar);
                Lsum += sunColor * phaseMix(dot(sunDir, dir), g) * ratioTrack(c, tex, pos, sunDir, tSun, rng);
            }
            float cz = 1.0 - 2.0 * nextFloat(rng);
            float az = 6.28318530718 * nextFloat(rng);
            float sz = sqrt(max(0.0, 1.0 - cz * cz));
            float3 w = float3(sz * cos(az), cz, sz * sin(az));
            float3 radiance = w.y >= 0.0 ? (e.present != 0 ? envSpecular(e, w, 0.6) : skyUp) : groundRadiance;
            float tw = slabExit(pos, w, base, top, kFar);
            if ((int(c.grid.w) & 2) == 0)
            Lsum += radiance * ambientScale * phaseMix(dot(w, dir), g) * 12.566370614359 * ratioTrack(c, tex, pos, w, tw, rng);
            // Continue the path in a direction drawn from the phase function.
            dir = samplePhase(dir, g, rng);
            o = pos;
            tcur = 0.0;
            tend = slabExit(pos, dir, base, top, maxDist);
        }
        if (transmitted)
            Tsum += 1.0;
    }
    float4 fresh = float4(Lsum / float(paths), Tsum / float(paths));
    RWTexture2D<float4> accum = p.accum;
    float4 mean = p.count == 0 ? fresh : lerp(accum[id.xy], fresh, 1.0 / float(p.count + 1));
    accum[id.xy] = mean;
    color.rgb = color.rgb * mean.a + mean.rgb * exposure;
    p.output[id.xy] = color;
}
