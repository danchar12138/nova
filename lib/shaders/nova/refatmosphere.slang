// Planetary RGB extinction for offline transport. Shares the public atmosphere's medium, not its realtime LUTs.
import nova.atmosphere;
import nova.sampling;

struct ReferenceAtmosphereRay
{
    float3 origin;   // planet-relative in km, with the reference radius subtracted from y
    float3 dir;      // unit direction
    float radius;
    float closest;   // signed distance to the line's closest point to the center, km
};

ReferenceAtmosphereRay referenceAtmosphereRay(AtmosphereData a, float3 originM, float3 dir)
{
    // The low part of 1/1000 corrects the Float32 reciprocal before the final rounding.
    // Otherwise an orbital grazing ray can sample the density peak at the wrong height.
    float3 metres = originM + float3(0, a.radii.w, 0);
    float3 o = mad(metres, 0.001, metres * -4.74974513e-11);
    return {o, dir, a.radii.x, -dot(o, dir) - a.radii.x * dir.y};
}

// Factor the squared radius difference before adding the planet radius: neither a centimetre of
// camera height nor a shallow ground intersection should round to zero on an Earth-sized planet.
float refAtmoSphereC(ReferenceAtmosphereRay ray, float height)
{
    return dot(ray.origin, ray.origin) + (2.0 * ray.radius) * (ray.origin.y - height) - height * height;
}

bool refAtmoRoots(ReferenceAtmosphereRay ray, float height, out float nearT, out float farT)
{
    float c = refAtmoSphereC(ray, height);
    float disc = ray.closest * ray.closest - c;
    nearT = farT = 0.0;
    if (disc <= 0.0) return false; // a tangent has no chord inside the sphere
    float q = ray.closest + (ray.closest >= 0.0 ? 1.0 : -1.0) * sqrt(disc);
    float other = c / q;
    nearT = min(q, other);
    farT = max(q, other);
    return true;
}

float refAtmoAltitude(ReferenceAtmosphereRay ray, float t)
{
    float3 p = mad(t, ray.dir, ray.origin);
    float d = dot(p, p) + 2.0 * ray.radius * p.y;
    return max(0.0, d / (sqrt(max(0.0, ray.radius * ray.radius + d)) + ray.radius));
}

struct ReferenceAtmosphereSegment
{
    float start;   // km along the ray
    float end;
    bool ground;  // opaque planet encountered before the input's endpoint
};

ReferenceAtmosphereSegment referenceAtmosphereSegment(AtmosphereData a, ReferenceAtmosphereRay ray, float limitM)
{
    if (refAtmoSphereC(ray, 0.0) < 0.0) return {0.0, 0.0, true};
    float start, end;
    if (!refAtmoRoots(ray, a.radii.y - a.radii.x, start, end)) return {0.0, 0.0, false};
    start = max(0.0, start);
    end = min(end, limitM * 0.001);
    if (start >= end) return {0.0, 0.0, false};
    float groundNear, groundFar;
    bool ground = refAtmoRoots(ray, 0.0, groundNear, groundFar) && groundNear >= 0.0 && groundNear < end;
    return {start, ground ? max(start, groundNear) : end, ground};
}

static const float4 kRefAtmoNodes = float4(0.1834346425, 0.5255324099, 0.7966664774, 0.9602898565);
static const float4 kRefAtmoWeights = float4(0.3626837834, 0.3137066459, 0.2223810345, 0.1012285363);

float3 refAtmoPanel(AtmosphereData a, ReferenceAtmosphereRay ray, float start, float end)
{
    float halfWidth = (end - start) * 0.5;
    float center = start + halfWidth;
    float3 sum = 0.0;
    [unroll]
    for (uint i = 0; i < 4; i++)
    {
        float span = kRefAtmoNodes[i] * halfWidth;
        // Integrate the same extinction expression that defines the shared public medium.
        float3 pair = sampleMedium(a, refAtmoAltitude(ray, center - span)).extinction
                    + sampleMedium(a, refAtmoAltitude(ray, center + span)).extinction;
        sum += pair * kRefAtmoWeights[i];
    }
    return sum * abs(halfWidth);
}

// Integrate an altitude-monotone branch, moving from low to high altitude (either ray direction).
// Ozone's corners are explicit knots. Scale-dependent panels resolve low-altitude Mie without
// making the step size of a tangent ray depend on the scene's far plane or the camera projection.
float3 refAtmoBranch(AtmosphereData a, ReferenceAtmosphereRay ray, float low, float high)
{
    float h = refAtmoAltitude(ray, low);
    float maxH = refAtmoAltitude(ray, high);
    float minScale = min(a.rayleigh.w, a.mieScatter.w);
    float3 depth = 0.0;
    bool increasing = low < high;
    while (low != high)
    {
        float nextH = h + max(2.0 * minScale, 0.35 * h);
        if (h < 10.0) nextH = min(nextH, 10.0);
        else if (h < 25.0) nextH = min(nextH, 25.0);
        else if (h < 40.0) nextH = min(nextH, 40.0);
        float cut = high;
        float nearT, farT;
        if (nextH > h && nextH < maxH && refAtmoRoots(ray, nextH, nearT, farT))
        {
            float t = increasing ? farT : nearT;
            if (t > min(low, high) && t < max(low, high)) cut = t;
        }
        depth += refAtmoPanel(a, ray, low, cut);
        low = cut;
        h = nextH;
    }
    return depth;
}

// RGB optical depth (dimensionless) through the shell, before any opaque-boundary visibility test.
float3 referenceAtmosphereDepth(AtmosphereData a, ReferenceAtmosphereRay ray, ReferenceAtmosphereSegment segment)
{
    if (segment.start == segment.end || !any(a.rayleigh.rgb + a.mieScatter.rgb + a.mieAbsorb.rgb + a.ozone.rgb > 0.0))
        return 0.0;
    float middle = clamp(ray.closest, segment.start, segment.end);
    return refAtmoBranch(a, ray, middle, segment.start) + refAtmoBranch(a, ray, middle, segment.end);
}

struct ReferenceAtmosphereFlight
{
    float distance; // metres, or the unchanged limit if no event precedes it
    bool scattered;
    float3 survival; // RGB transmittance divided by the no-event probability
    float3 rayleigh; // RGB event weights, before angular phase evaluation
    float3 mie;
};

// Sample one RGB channel uniformly for the proposal (not for the transported radiance).
// A null-collision majorant for that channel covers the entire finite shell interval. Compute
// the marginal RGB proposal PDF for either escape or collision so no channel is discarded.
ReferenceAtmosphereFlight referenceAtmosphereFlight(AtmosphereData a, ReferenceAtmosphereRay ray, ReferenceAtmosphereSegment segment, float limitM, inout Rng rng)
{
    ReferenceAtmosphereFlight flight = {limitM, false, 1.0, 0.0, 0.0};
    if (segment.start >= segment.end) return flight;
    float lowest = refAtmoAltitude(ray, clamp(ray.closest, segment.start, segment.end));
    float highest = max(refAtmoAltitude(ray, segment.start), refAtmoAltitude(ray, segment.end));
    // Pad both ends before evaluating the profiles, including the zero-density ozone shoulders.
    // A purely relative pad on the coefficients would leave a rounded-to-zero bound uncorrected.
    lowest = max(0.0, lowest - 0.001);
    highest = max(lowest, highest + 0.001);
    float ozoneDensity = saturate(1.0 - abs(clamp(25.0, lowest, highest) - 25.0) / 15.0);
    float3 bound = a.rayleigh.rgb * exp(-lowest / a.rayleigh.w)
                 + (a.mieScatter.rgb + a.mieAbsorb.rgb) * exp(-lowest / a.mieScatter.w)
                 + a.ozone.rgb * ozoneDensity;
    if (!any(bound > 0.0)) return flight;
    uint channel = min(2u, uint(3.0 * nextFloat(rng)));
    // Tiny rounding margin keeps the bound conservative at the density maximum.
    float majorant = bound[channel] * 1.0001;
    if (majorant > 0.0)
    {
        // Track a distance relative to entry to retain precision on orbital rays.
        float span = segment.end - segment.start;
        float x = 0.0;
        while (true)
        {
            x -= log(max(1.0 - nextFloat(rng), 5.96046448e-8)) / majorant;
            if (x >= span) break;
            float t = segment.start + x;
            Medium m = sampleMedium(a, refAtmoAltitude(ray, t));
            if (nextFloat(rng) * majorant >= m.extinction[channel]) continue;
            segment.end = t;
            float3 depth = referenceAtmosphereDepth(a, ray, segment);
            // Extinction enters the collision PDF; use a log-weight to keep a vacuum RGB
            // channel from making the other, optically thick channels underflow to zero.
            float3 logP;
            [unroll]
            for (uint c = 0; c < 3; c++)
                logP[c] = m.extinction[c] > 0.0 ? log(m.extinction[c]) - depth[c] : -1e30;
            float scale = max(logP.x, max(logP.y, logP.z));
            float3 p = exp(logP - scale);
            float3 q = p * (3.0 / (p.x + p.y + p.z));
            flight.distance = t * 1000.0;
            flight.scattered = true;
            flight.survival = 0.0;
            [unroll]
            for (uint c = 0; c < 3; c++)
            {
                if (m.extinction[c] <= 0.0) continue;
                flight.rayleigh[c] = q[c] * (m.rayleighS[c] / m.extinction[c]);
                flight.mie[c] = q[c] * (m.mieS[c] / m.extinction[c]);
            }
            return flight;
        }
    }
    float3 depth = referenceAtmosphereDepth(a, ray, segment);
    float3 tr = exp(min(depth.x, min(depth.y, depth.z)) - depth);
    flight.survival = tr * (3.0 / (tr.x + tr.y + tr.z));
    return flight;
}

float3 referenceAtmosphereTransmittance(AtmosphereData a, float3 origin, float3 dir, float distance)
{
    ReferenceAtmosphereRay ray = referenceAtmosphereRay(a, origin, dir);
    ReferenceAtmosphereSegment segment = referenceAtmosphereSegment(a, ray, distance);
    return segment.ground ? 0.0 : exp(-referenceAtmosphereDepth(a, ray, segment));
}

float3 refAtmoScatterPhase(AtmosphereData a, float3 rayleigh, float3 mie, float cosine)
{
    return rayleigh * rayleighPhase(cosine) + mie * miePhase(a.mieAbsorb.w, cosine);
}

// Uniform for Rayleigh, HG for Cornette–Shanks; accepting with (1+cos²)/2 gives the desired phase.
// The mixture is chosen using total RGB response; divide the RGB phase by that same mixture PDF.
float3 refAtmoScatterDirection(AtmosphereData a, float3 axis, float3 rayleigh, float3 mie, inout Rng rng, out float3 weight)
{
    float r = rayleigh.x + rayleigh.y + rayleigh.z;
    float m = mie.x + mie.y + mie.z;
    float pRayleigh = r / (r + m);   // caller has already excluded a pure absorption event
    float g = nextFloat(rng) < pRayleigh ? 0.0 : a.mieAbsorb.w;
    float c;
    do { c = sampleHenyeyGreensteinCosine(g, 2.0 * nextFloat(rng) - 1.0); }
    while (nextFloat(rng) * 2.0 > 1.0 + c * c);
    float phi = 2.0 * kAtmPi * nextFloat(rng);
    float s = sqrt(max(0.0, (1.0 - c) * (1.0 + c)));
    float3 t, b;
    orthonormalBasis(axis, t, b);
    float pR = rayleighPhase(c), pM = miePhase(a.mieAbsorb.w, c);
    weight = (rayleigh * pR + mie * pM) / lerp(pM, pR, pRayleigh);
    return normalize(axis * c + (t * cos(phi) + b * sin(phi)) * s);
}

float3 refAtmoSolarDirection(AtmosphereData a, inout Rng rng)
{
    float x = a.reserved.x * nextFloat(rng);
    float thetaSin = sqrt(x * (2.0 - x));
    float phi = 2.0 * kAtmPi * nextFloat(rng);
    float3 t, b;
    orthonormalBasis(a.sun.xyz, t, b);
    return normalize(a.sun.xyz * (1.0 - x) + (t * cos(phi) + b * sin(phi)) * thetaSin);
}

// E = L * pi * sin²(radius) by integration over a plane facing the disc. NEE multiplies L by
// the uniform-cone solid angle, while an unobstructed camera/specular hit simply receives L.
float3 refAtmoSolarNee(AtmosphereData a) { return a.sunE.rgb * (2.0 / (2.0 - a.reserved.x)); }

float3 refAtmoSolarRadiance(AtmosphereData a, float3 dir)
{
    float3 delta = a.sun.xyz - dir;
    return dot(delta, delta) <= 2.0 * a.reserved.x ? a.sunE.rgb / (kAtmPi * a.reserved.x * (2.0 - a.reserved.x)) : 0.0;
}

float3 refAtmoOuterRadiance(AtmosphereData a, float3 dir, bool sunByHit, float solarScale = 1.0)
{
    float night = saturate((0.05 - a.sun.y) / 0.2);
    float3 color = a.night.rgb + starField(dir, a.moonE.w) * (night * night * smoothstep(0.0, 0.15, dir.y));
    if (sunByHit)
        color += refAtmoSolarRadiance(a, dir) * solarScale;
    return color;
}

float3 refAtmoWorldNormal(AtmosphereData a, float3 point)
{
    return normalize(point + float3(0, a.radii.w + a.radii.x * 1000.0, 0));
}
