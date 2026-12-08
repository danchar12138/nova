// nova/cloudcommon: the cloud layer's parameters and density field, shared by the cloud march (clouds.slang) and its Monte Carlo ground truth
// (cloud_reference.slang). Density = weather map (coverage, cloud type) x height profile x tiling shape noise eroded by detail noise.
import nova.common;

struct CloudParams
{
    float4 layer;   // base altitude (m), top altitude (m), coverage 0..1, extinction scale (1/m at density 1)
    float4 wind;    // direction x, z, speed (m/s), time (s)
    float4 light;   // sun scale, ambient scale, anisotropy g, powder strength
    float4 shape;   // shape scale (1/m), detail scale (1/m), erosion strength, cloud type (0 stratus .. 1 cumulus)
    float4 march;   // steps, light steps, max distance (m), fade distance (m)
    float4 cam;     // focal x, focal y, perspective, frame
    float4 misc;    // weather map scale (1/m), darkening (rain clouds), ground albedo, powder strength
    float4 amb;     // sky and ground light inside the cloud: share that always gets through, extinction factor of the sky light, unused, unused
    float4 ms;      // multiple scattering octaves: energy factor a, extinction factor b, phase eccentricity factor c, octave count
};

/// The noise textures the density field reads.
struct CloudTex
{
    DescriptorHandle<Texture3D<float4>> shape;
    DescriptorHandle<Texture3D<float4>> detail;
    DescriptorHandle<Texture2D<float4>> weather;
    DescriptorHandle<SamplerState> samp;   // linear, repeat
};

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
float cloudDensity(CloudParams c, CloudTex t, float3 pos, bool detailed)
{
    float h = (pos.y - c.layer.x) / max(c.layer.y - c.layer.x, 1.0);
    if (h <= 0.0 || h >= 1.0)
        return 0.0;
    float3 windOffset = float3(c.wind.x, 0, c.wind.y) * (c.wind.z * c.wind.w);
    float2 wuv = (pos.xz + windOffset.xz) * c.misc.x;
    float4 wm = t.weather.SampleLevel(t.samp, wuv, 0);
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
    float4 s = t.shape.SampleLevel(t.samp, sp, 0);
    float fbm = dot(s.gba, float3(0.625, 0.25, 0.125));
    float shape = remap01(s.r, 1.0 - fbm * 0.9, 1.0);
    float d = shape * heightGrad * cloudiness;
    d = saturate(d * 1.6 - (1.0 - cloudiness) * 0.15);
    if (detailed && d > 0.0)
    {
        float3 dp = (pos + windOffset * 1.2) * c.shape.y;
        float3 det = t.detail.SampleLevel(t.samp, dp, 0).rgb;
        float erosion = dot(det, float3(0.625, 0.25, 0.125));
        d = saturate(remap01(d, erosion * c.shape.z * lerp(0.55, 1.0, h), 1.0));
    }
    return d;
}
