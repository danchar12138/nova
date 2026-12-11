// Planetary RGB extinction for offline transport. Shares the public atmosphere's medium, not its realtime LUTs.
import nova.atmosphere;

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
