// Exact optical depth and free flight for Nova's height profile: constant below the base, exponential above.
// Distances are world-ray metres, heights are relative to the base, and optical depth is dimensionless.
float fogHeightDensity(float baseDensity, float falloff, float relativeHeight)
{
    return baseDensity * exp(-falloff * max(relativeHeight, 0.0));
}

struct ReferenceHeightSegment
{
    float flatLength;
    float expLength;
    float startHeight;
    float denseHeight;  // lowest height on the exponential portion
    bool flatFirst;
};

ReferenceHeightSegment referenceHeightSegment(float h, float dy, float distance)
{
    ReferenceHeightSegment segment = {};
    if (h <= 0.0)
    {
        segment.flatFirst = true;
        segment.flatLength = dy > 0.0 ? min(-h / dy, distance) : distance;
        segment.expLength = distance - segment.flatLength;
    }
    else
    {
        float crossing = dy < 0.0 ? h / -dy : distance;
        segment.expLength = min(crossing, distance);
        segment.flatLength = distance - segment.expLength;
        segment.startHeight = h;
        segment.denseHeight = dy < 0.0 ? (distance >= crossing ? 0.0 : max(0.0, h + dy * distance)) : h;
    }
    return segment;
}

float referenceHeightExponentialDepth(float3 profile, float rate, ReferenceHeightSegment segment)
{
    if (segment.expLength <= 0.0)
        return 0.0;
    float dense = fogHeightDensity(profile.x, profile.y, segment.denseHeight);
    // Integrate from the denser end, so the exponential never grows or overflows on descending rays.
    float extent = abs(rate) * segment.expLength;
    if (extent < 1e-2)
        return dense * segment.expLength * (1.0 - extent * (0.5 - extent * (1.0 / 6.0 - extent / 24.0)));
    return (dense / abs(rate)) * (1.0 - exp(-extent));
}

float referenceHeightDepth(float3 profile, float originY, float dy, float distance)
{
    if (profile.y == 0.0)
        return profile.x * distance;
    ReferenceHeightSegment s = referenceHeightSegment(originY - profile.z, dy, distance);
    return s.flatLength * profile.x + referenceHeightExponentialDepth(profile, profile.y * dy, s);
}

float referenceHeightFlight(float3 profile, float originY, float dy, float limit, float opticalTarget)
{
    if (profile.y == 0.0)
        return min(limit, opticalTarget / profile.x);
    ReferenceHeightSegment s = referenceHeightSegment(originY - profile.z, dy, limit);
    float flatDepth = s.flatLength * profile.x;
    if (s.flatFirst)
    {
        if (opticalTarget < flatDepth)
            return min(limit, opticalTarget / profile.x);
        opticalTarget -= flatDepth;
    }
    float rate = profile.y * dy;
    float depth = referenceHeightExponentialDepth(profile, rate, s);
    if (opticalTarget >= depth)
        return !s.flatFirst && opticalTarget - depth < flatDepth
            ? min(limit, s.expLength + (opticalTarget - depth) / profile.x) : limit;
    float start = s.flatFirst ? s.flatLength : 0.0;
    if (opticalTarget <= 0.0)
        return start;
    float logStartDensity = log(profile.x) - profile.y * s.startHeight;
    float distance;
    if (rate == 0.0)
        distance = opticalTarget / fogHeightDensity(profile.x, profile.y, s.startHeight);
    else
    {
        // log1p in optical space: small angles use a series; high-altitude descending rays avoid
        // underflow of their start density and overflow of the density ratio.
        float logRatio = log(opticalTarget) + log(abs(rate)) - logStartDensity;
        if (logRatio < -6.0)
        {
            float ratio = (rate > 0.0 ? -1.0 : 1.0) * exp(logRatio);
            distance = exp(log(opticalTarget) - logStartDensity) * (1.0 - ratio * (0.5 - ratio / 3.0));
        }
        else if (rate < 0.0)
            distance = (max(logRatio, 0.0) + log(1.0 + exp(-abs(logRatio)))) / -rate;
        else
            distance = -log(max(1.0 - exp(logRatio), 1e-30)) / rate;
    }
    return min(limit, start + min(distance, s.expLength));
}
