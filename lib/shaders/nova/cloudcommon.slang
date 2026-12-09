// nova/cloudcommon: the cloud layer's parameters and density field, shared by the cloud march (clouds.slang) and its Monte Carlo ground truth
// (cloud_reference.slang). Density = weather map (coverage, cloud type) x height profile x tiling shape noise eroded by detail noise.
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
    float4 misc;    // weather map scale (1/m), darkening (rain clouds), ground albedo, powder strength
    float4 amb;     // sky and ground light inside the cloud: share that always gets through, extinction factor of the sky light, solid angle of the glow around the sun, unused
    float4 ms;      // multiple scattering octaves: energy factor a, extinction factor b, phase eccentricity factor c, octave count
    float4 grid;    // light cache: horizontal cell size (m), gain of the cached sun multiple scattering (0 = cache off), first octave the cache replaces, diagnostics bits
    float4 grid2;   // light cache: gain of the cached sky and ground light, share of the sky light that always gets through where the cache holds the rest, strength of the directional term, extinction factor of the sky/ground source
};

// Light cache (clouds.ts "lightCache"): the multiple scattering of the layer on a world space grid of kMsXZ x kMsY x kMsXZ cells that follows the camera
// (a torus in x and z: cell (i, j) holds the world cell whose index is congruent to i modulo kMsXZ inside the window around the camera).
static const int kMsXZ = 128;
static const int kMsY = 24;
static const float kMsMinSigma = 0.0012;   // 1/m: cells with less extinction than this are empty space for the diffusion
static const float kMsLeak = 0.0;          // share of the half cell the light crosses to the free boundary of a cell next to empty space

/// Index of the first world cell of the window around the camera.
int2 msBaseCell(CloudParams c, float3 cameraPos)
{
    return int2(floor(cameraPos.xz / c.grid.x)) - kMsXZ / 2;
}

/// The world cell of the window that grid column (ix, iz) holds.
int2 msWorldCell(int2 base, int2 i)
{
    return base + (((i - base) % kMsXZ) + kMsXZ) % kMsXZ;
}

/// Weight (1 inside, 0 outside) of the cache at a world position: it fades out over the outer fifth of the window.
float msWindowWeight(CloudParams c, float3 cameraPos, float3 pos)
{
    float2 d = abs(pos.xz - cameraPos.xz) / (c.grid.x * float(kMsXZ / 2));
    return saturate((1.0 - max(d.x, d.y)) * 5.0);
}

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

/// Optical depth from `pos` toward the sun through the layer: cubically growing segments out to the end of the layer along the sun ray (at most 20 km:
/// a low sun shines through tens of kilometers of cloud), the first two with the detail noise.
float cloudSunDepth(CloudParams c, CloudTex tex, float3 pos, float3 sunDir, int lightSteps)
{
    float tau = 0.0;
    float reach = min(sunDir.y > 1e-3 ? (c.layer.y - pos.y) / sunDir.y : 20000.0, 20000.0);
    float edgePrev = 0.0;
    for (int k = 1; k <= lightSteps; k++)
    {
        float kf = float(k) / float(lightSteps);
        float edge = reach * kf * kf * kf;
        float3 lp = pos + sunDir * (0.5 * (edge + edgePrev));
        tau += cloudDensity(c, tex, lp, k <= 2) * (edge - edgePrev);
        edgePrev = edge;
    }
    return tau * c.layer.w;
}

static const float kBandY[4] = { 0.06, 0.235, 0.5, 0.82 };
static const float kBandW[4] = { 0.12, 0.23, 0.30, 0.35 };
static const int kBandTaps[4] = { 4, 4, 3, 3 };

/// The light the layer scatters besides the sun: the sky in four elevation bands, the glow around the sun, the light the ground sends back up.
struct CloudSky
{
    float3 band[4];
    float3 glow;
    float3 ground;
    float scale;
};

CloudSky cloudSkyPrepare(CloudParams c, FrameData f, EnvData e, float3 sunDir)
{
    CloudSky s;
    float3 skyUp = e.present != 0 ? envIrradiance(e, float3(0, 1, 0)) : f.ambient.rgb * (1.0 / 3.14159265);
    // Sky radiance in four elevation bands of equal solid angle weight (prefiltered taps around the sky): the clouds scatter the sky from every
    // direction, and the directions near the horizon are blocked by the cloud mass itself, so each band is attenuated by its own path length through
    // the layer.
    for (int b = 0; b < 4; b++)
    {
        s.band[b] = skyUp;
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
            s.band[b] = sum / float(kBandTaps[b]);
        }
    }
    s.scale = c.light.y * (1.0 - c.misc.y * 0.4);
    // The glow of the sky around the sun is a bright, narrow light source of its own that the clouds scatter forward (phase function, same attenuation
    // as the sun): it is added to the sun term as a disc of c.amb.z steradians with the radiance of the sky toward the sun.
    s.glow = float3(0, 0, 0);
    if (e.present != 0)
        s.glow = envSpecular(e, normalize(float3(sunDir.x, max(sunDir.y, 0.02), sunDir.z)), 0.45) * c.amb.z * s.scale;
    // Light the ground sends back up: the sun and the sky on a diffuse ground of albedo c.misc.z.
    s.ground = c.misc.z * (f.sunRadiance.rgb * c.light.x * max(sunDir.y, 0.0) * (1.0 / 3.14159265) + skyUp);
    return s;
}

static const float3 kLum = float3(0.2126, 0.7152, 0.0722);

/// Sky and ground light scattered at `pos` (`throughShare`: the share of it that always gets through, c.amb.x without the light cache): the optical depth up to the top of the layer and down to its base (two coarse taps and one) shades the
/// two hemispheres; the light that gets through the cloud is partly scattered on the way in, so it is attenuated less than Beer-Lambert says. `skyLight` and `groundLight` are the two parts.
void cloudAmbientParts(CloudParams c, CloudTex tex, CloudSky s, float3 pos, float throughShare, out float3 skyLight, out float3 groundLight)
{
    float base = c.layer.x, top = c.layer.y, ext = c.layer.w;
    float upLen = top - pos.y, downLen = pos.y - base;
    float tauUp = (cloudDensity(c, tex, pos + float3(0, upLen * 0.25, 0), false) * 0.5 + cloudDensity(c, tex, pos + float3(0, upLen * 0.7, 0), false) * 0.5) * upLen * ext;
    float tauDown = cloudDensity(c, tex, pos - float3(0, downLen * 0.5, 0), false) * downLen * ext;
    skyLight = float3(0, 0, 0);
    for (int b = 0; b < 4; b++)
        skyLight += s.band[b] * (kBandW[b] * (throughShare + (1.0 - throughShare) * exp(-tauUp * c.amb.y / kBandY[b])));
    float visDown = throughShare + (1.0 - throughShare) * exp(-tauDown * c.amb.y / 0.5);
    skyLight *= 0.5 * s.scale;
    groundLight = s.ground * (0.5 * s.scale * visDown);
}

float3 cloudAmbient(CloudParams c, CloudTex tex, CloudSky s, float3 pos, float throughShare)
{
    float3 skyLight, groundLight;
    cloudAmbientParts(c, tex, s, pos, throughShare, skyLight, groundLight);
    return skyLight + groundLight;
}
