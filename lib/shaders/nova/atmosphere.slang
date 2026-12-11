// nova/atmosphere: physically based sky and aerial perspective after Hillaire 2020, "A Scalable and Production Ready Sky and Atmosphere
// Rendering Technique". Lengths inside the atmosphere are kilometers, radiance is "before exposure" in scene units (the sun illuminance
// at the top of the atmosphere is AtmosphereData.sunE). The CPU side is lib/nova/render/atmosphere.ts (keep the layout in sync).
//
// Frames: the planet is a sphere of radius `radii.x` centered below the origin; a point at height h meters is (x, bottom + h / 1000, z).
// Every LUT works in a local frame where the observer is at (0, r, 0) and +Y is up.
import nova.common;

static const float kAtmPi = 3.14159265358979;

struct AtmosphereData
{
    float4 rayleigh;     // xyz = scattering per km at sea level, w = scale height km
    float4 mieScatter;   // xyz = scattering per km at sea level, w = scale height km
    float4 mieAbsorb;    // xyz = absorption per km at sea level, w = Mie phase anisotropy g
    float4 ozone;        // xyz = absorption per km at full ozone density
    float4 ground;       // xyz = ground albedo, w = multiple scattering factor
    float4 radii;        // x = planet radius km, y = top of atmosphere radius km, z = distance of the last aerial perspective slice km, w = world y = 0 altitude in meters
    float4 sun;          // xyz = unit direction toward the sun, w = cos of the sun's angular radius
    float4 sunE;         // rgb = illuminance at the top of the atmosphere (scene units), w = sun disc radiance limit
    float4 moon;         // xyz = unit direction toward the moon, w = cos of its angular radius (> 1: no moon)
    float4 moonE;        // rgb = radiance of the moon disc, w = star radiance
    float4 night;        // rgb = radiance of the night sky, w = km of aerial perspective per scene meter
    float4 reserved;    // x = 1 - cos(sun angular radius), computed without cancellation for the reference sun
};

static const uint kTransmittanceWidth = 256;
static const uint kTransmittanceHeight = 64;
static const uint kMultiScatterSize = 32;
static const uint kSkyViewWidth = 192;
static const uint kSkyViewHeight = 108;
static const uint kAerialSize = 32;

// The LUTs a shader reads.
struct AtmoLuts
{
    Texture2D<float4> transmittance;
    Texture2D<float4> multiScatter;
    SamplerState samp;
};

float fromUnitToSubUvs(float u, float resolution) { return (u + 0.5 / resolution) * (resolution / (resolution + 1.0)); }
float fromSubUvsToUnit(float u, float resolution) { return (u - 0.5 / resolution) * (resolution / (resolution - 1.0)); }

// Distance along the ray to the first intersection with the sphere (centered at the origin) at or in front of the origin, -1 for none.
float raySphereNearest(float3 o, float3 d, float r)
{
    float b = dot(o, d);
    float c = dot(o, o) - r * r;
    if (c > 0.0 && b > 0.0)
        return -1.0;
    float disc = b * b - c;
    if (disc < 0.0)
        return -1.0;
    float s = sqrt(disc);
    float t0 = -b - s;
    float t1 = -b + s;
    return t0 >= 0.0 ? t0 : (t1 >= 0.0 ? t1 : -1.0);
}

float rayleighPhase(float cosTheta) { return 3.0 / (16.0 * kAtmPi) * (1.0 + cosTheta * cosTheta); }

// Cornette-Shanks phase function; `cosTheta` is the cosine of the angle between the view ray and the direction toward the light.
float miePhase(float g, float cosTheta)
{
    float k = 3.0 / (8.0 * kAtmPi) * (1.0 - g * g) / (2.0 + g * g);
    return k * (1.0 + cosTheta * cosTheta) / pow(max(1.0 + g * g - 2.0 * g * cosTheta, 1e-4), 1.5);
}

struct Medium
{
    float3 scattering;
    float3 extinction;
    float3 rayleighS;
    float3 mieS;
};

Medium sampleMedium(AtmosphereData a, float altitude)
{
    float dR = exp(-altitude / a.rayleigh.w);
    float dM = exp(-altitude / a.mieScatter.w);
    float dO = saturate(altitude < 25.0 ? altitude / 15.0 - 2.0 / 3.0 : -altitude / 15.0 + 8.0 / 3.0);
    Medium m;
    m.rayleighS = a.rayleigh.xyz * dR;
    m.mieS = a.mieScatter.xyz * dM;
    m.scattering = m.rayleighS + m.mieS;
    m.extinction = m.scattering + a.mieAbsorb.xyz * dM + a.ozone.xyz * dO;
    return m;
}

// ---- transmittance LUT: (view zenith cosine, height) -> transmittance to the top of the atmosphere ------------------------------

float2 transmittanceUv(AtmosphereData a, float r, float mu)
{
    float bottom = a.radii.x, top = a.radii.y;
    r = clamp(r, bottom, top);
    float h = sqrt(max(top * top - bottom * bottom, 0.0));
    float rho = sqrt(max(r * r - bottom * bottom, 0.0));
    float disc = r * r * (mu * mu - 1.0) + top * top;
    float d = max(0.0, -r * mu + sqrt(max(disc, 0.0)));
    float dMin = top - r;
    float dMax = rho + h;
    return float2((d - dMin) / max(dMax - dMin, 1e-6), rho / h);
}

void transmittanceParams(AtmosphereData a, float2 uv, out float r, out float mu)
{
    float bottom = a.radii.x, top = a.radii.y;
    float h = sqrt(max(top * top - bottom * bottom, 0.0));
    float rho = h * uv.y;
    r = sqrt(rho * rho + bottom * bottom);
    float dMin = top - r;
    float dMax = rho + h;
    float d = dMin + uv.x * (dMax - dMin);
    mu = d == 0.0 ? 1.0 : clamp((h * h - rho * rho - d * d) / (2.0 * r * d), -1.0, 1.0);
}

float3 computeTransmittance(AtmosphereData a, float r, float mu)
{
    float bottom = a.radii.x, top = a.radii.y;
    float3 p = float3(0, r, 0);
    float3 v = float3(sqrt(max(1.0 - mu * mu, 0.0)), mu, 0);
    float tMax = max(raySphereNearest(p, v, top), 0.0);
    const int kSteps = 48;
    float dt = tMax / float(kSteps);
    float3 depth = float3(0, 0, 0);
    for (int i = 0; i < kSteps; i++)
    {
        float t = (float(i) + 0.5) * dt;
        float alt = length(p + v * t) - bottom;
        depth += sampleMedium(a, alt).extinction * dt;
    }
    return exp(-depth);
}

float3 sampleTransmittance(AtmoLuts l, AtmosphereData a, float r, float mu)
{
    float2 uv = transmittanceUv(a, r, mu);
    uv = float2(fromUnitToSubUvs(uv.x, float(kTransmittanceWidth)), fromUnitToSubUvs(uv.y, float(kTransmittanceHeight)));
    return l.transmittance.SampleLevel(l.samp, uv, 0).rgb;
}

// ---- multiple scattering LUT: (sun zenith cosine, height) -> isotropic multiple scattering luminance per unit illuminance --------

float3 sampleMultiScatter(AtmoLuts l, AtmosphereData a, float r, float sunCos)
{
    float2 uv = float2(saturate(sunCos * 0.5 + 0.5), saturate((r - a.radii.x) / (a.radii.y - a.radii.x)));
    uv = float2(fromUnitToSubUvs(uv.x, float(kMultiScatterSize)), fromUnitToSubUvs(uv.y, float(kMultiScatterSize)));
    return l.multiScatter.SampleLevel(l.samp, uv, 0).rgb;
}

struct ScatterOut
{
    float3 L;        // in-scattered luminance toward the viewer
    float3 T;        // transmittance along the ray
    float3 msAs1;    // multiple scattering transfer (only for the multiple scattering LUT)
};

// Single scattering (plus the multiple scattering LUT when `useMs`) along the ray P + t V for t in [0, tMaxLimit]. `S` points toward the sun,
// `sunE` is the illuminance at the top of the atmosphere. Sample positions follow t = tMax * (i / steps)^2 (denser near the viewer).
ScatterOut integrateScattering(AtmoLuts luts, AtmosphereData a, float3 P, float3 V, float3 S, float3 sunE, float tMaxLimit, int steps,
                               bool uniformPhase, bool useMs, bool useGround)
{
    float bottom = a.radii.x, top = a.radii.y;
    ScatterOut o;
    o.L = float3(0, 0, 0);
    o.T = float3(1, 1, 1);
    o.msAs1 = float3(0, 0, 0);
    float tBottom = raySphereNearest(P, V, bottom);
    float tTop = raySphereNearest(P, V, top);
    if (tTop < 0.0)
        return o;
    float tMax = tBottom >= 0.0 ? min(tBottom, tTop) : tTop;
    bool reachesGround = tBottom >= 0.0 && tBottom <= tTop && tBottom <= tMaxLimit;
    tMax = min(tMax, tMaxLimit);
    float cosTheta = dot(S, V);
    float phaseR = uniformPhase ? 1.0 / (4.0 * kAtmPi) : rayleighPhase(cosTheta);
    float phaseM = uniformPhase ? 1.0 / (4.0 * kAtmPi) : miePhase(a.mieAbsorb.w, cosTheta);
    float invSteps = 1.0 / float(steps);
    for (int i = 0; i < steps; i++)
    {
        float u0 = float(i) * invSteps;
        float u1 = float(i + 1) * invSteps;
        float t0 = tMax * u0 * u0;
        float t1 = tMax * u1 * u1;
        float dt = t1 - t0;
        float3 pos = P + V * (0.5 * (t0 + t1));
        float r = length(pos);
        Medium m = sampleMedium(a, r - bottom);
        float3 sampleT = exp(-m.extinction * dt);
        float sunCos = dot(pos / r, S);
        float3 tSun = sampleTransmittance(luts, a, r, sunCos);
        float shadow = raySphereNearest(pos, S, bottom) >= 0.0 ? 0.0 : 1.0;
        float3 ms = useMs ? sampleMultiScatter(luts, a, r, sunCos) : float3(0, 0, 0);
        float3 phaseScatter = m.rayleighS * phaseR + m.mieS * phaseM;
        float3 sc = sunE * (shadow * tSun * phaseScatter + ms * m.scattering);
        float3 ext = max(m.extinction, float3(1e-9, 1e-9, 1e-9));
        float3 oneMinusT = float3(1, 1, 1) - sampleT;
        o.L += o.T * sc * oneMinusT / ext;
        o.msAs1 += o.T * m.scattering * oneMinusT / ext;
        o.T *= sampleT;
    }
    if (useGround && reachesGround)
    {
        float3 pg = P + V * tBottom;
        float3 n = normalize(pg);
        float nDotL = saturate(dot(n, S));
        float3 tSunG = sampleTransmittance(luts, a, bottom, dot(n, S));
        o.L += sunE * tSunG * nDotL * a.ground.xyz / kAtmPi * o.T;
    }
    return o;
}

// ---- sky view LUT: (azimuth relative to the sun, latitude) -> sky luminance for an observer at the current height ----------------

void skyViewParams(AtmosphereData a, float viewHeight, float2 uvIn, out float viewZenithCos, out float lightViewCos)
{
    float2 uv = float2(fromSubUvsToUnit(uvIn.x, float(kSkyViewWidth)), fromSubUvsToUnit(uvIn.y, float(kSkyViewHeight)));
    float bottom = a.radii.x;
    float vHorizon = sqrt(max(viewHeight * viewHeight - bottom * bottom, 0.0));
    float cosBeta = vHorizon / viewHeight;
    float beta = acos(cosBeta);
    float zenithHorizonAngle = kAtmPi - beta;
    if (uv.y < 0.5)
    {
        float coord = 1.0 - 2.0 * uv.y;
        coord = 1.0 - coord * coord;
        viewZenithCos = cos(zenithHorizonAngle * coord);
    }
    else
    {
        float coord = uv.y * 2.0 - 1.0;
        coord *= coord;
        viewZenithCos = cos(zenithHorizonAngle + beta * coord);
    }
    float coordX = uv.x * uv.x;
    lightViewCos = -(coordX * 2.0 - 1.0);
}

float2 skyViewUv(AtmosphereData a, bool intersectGround, float viewZenithCos, float lightViewCos, float viewHeight)
{
    float bottom = a.radii.x;
    float vHorizon = sqrt(max(viewHeight * viewHeight - bottom * bottom, 0.0));
    float cosBeta = vHorizon / viewHeight;
    float beta = acos(cosBeta);
    float zenithHorizonAngle = kAtmPi - beta;
    float viewZenithAngle = acos(clamp(viewZenithCos, -1.0, 1.0));
    float2 uv;
    if (!intersectGround)
    {
        float coord = saturate(viewZenithAngle / zenithHorizonAngle);
        coord = 1.0 - coord;
        coord = sqrt(coord);
        coord = 1.0 - coord;
        uv.y = coord * 0.5;
    }
    else
    {
        float coord = saturate((viewZenithAngle - zenithHorizonAngle) / beta);
        coord = sqrt(coord);
        uv.y = coord * 0.5 + 0.5;
    }
    uv.x = sqrt(saturate(-lightViewCos * 0.5 + 0.5));
    return float2(fromUnitToSubUvs(uv.x, float(kSkyViewWidth)), fromUnitToSubUvs(uv.y, float(kSkyViewHeight)));
}

// Direction `d` (unit, world) seen from the observer at planet radius `viewHeight`: cosine to zenith and to the sun's azimuth.
float3 skyViewLookup(Texture2D<float4> skyView, SamplerState samp, AtmosphereData a, float viewHeight, float3 d)
{
    float3 s = a.sun.xyz;
    float2 dh = d.xz;
    float2 sh = s.xz;
    float dl = length(dh), sl = length(sh);
    float lightViewCos = (dl > 1e-5 && sl > 1e-5) ? dot(dh / dl, sh / sl) : 1.0;
    bool ground = raySphereNearest(float3(0, viewHeight, 0), d, a.radii.x) >= 0.0;
    float2 uv = skyViewUv(a, ground, d.y, lightViewCos, viewHeight);
    return skyView.SampleLevel(samp, uv, 0).rgb;
}

// ---- aerial perspective volume: slice k holds the distance km = max * ((k + 0.5) / N)^2 ---------------------------------------------

float aerialSliceDistance(float maxKm, uint k) { float w = (float(k) + 0.5) / float(kAerialSize); return maxKm * w * w; }

// Observer radius for a camera at world height `y` meters.
float observerRadius(AtmosphereData a, float y)
{
    return min(a.radii.x + max((y + a.radii.w) * 0.001, 0.0005), a.radii.y - 0.01);
}

// View ray in camera space for the pixel uv (0..1, y down) of a perspective projection with focal scales `focal`; z = -1.
float3 viewRayForUv(float2 uv, float2 focal)
{
    float2 ndc = float2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    return float3(ndc.x / focal.x, ndc.y / focal.y, -1.0);
}

// Camera space direction to world space (the view matrix is a rigid transform: its 3x3 part is a rotation).
float3 viewToWorldDir(FrameData f, float3 v)
{
    return mul(v, (float3x3)f.view);
}

// Cheap hash for stars.
float3 hash33(float3 p)
{
    p = frac(p * float3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return frac((p.xxy + p.yxx) * p.zyx);
}

// Radiance of the stars in direction `d`: small points on a sparse grid on the sphere (about one pixel wide at 60 degrees and 1080p).
float starField(float3 d, float radiance)
{
    float3 p = d * 48.0;
    float3 cell = floor(p);
    float3 f = frac(p);
    float3 h = hash33(cell);
    if (h.x < 0.965)
        return 0.0;
    float3 c = 0.25 + 0.5 * hash33(cell + 7.0);
    float dist = length(f - c);
    float size = 0.10;
    float v = saturate(1.0 - dist / size);
    // Brightness varies from star to star.
    return radiance * v * v * (0.15 + 3.0 * h.y * h.y * h.y);
}
