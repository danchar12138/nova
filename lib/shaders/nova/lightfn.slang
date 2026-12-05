// nova/lightfn: light profiles (IES photometry, projected cookies) and area lights (rectangles, spheres), shared by the raster lighting
// pass (lighting.slang) and the reference path tracer. Rectangle diffuse light is the exact Lambert integral over the polygon (the
// diffuse case of linearly transformed cosines, clipped to the horizon); the specular lobe uses the most representative point of the
// emitter with the roughness widening and energy normalization of Karis (Real Shading in Unreal Engine 4).
import nova.common;
import nova.pbr;

/// Multiplier of a light's intensity toward the surface point: IES photometric profile and projected cookie. `fromLight` is the unit
/// vector from the light to the point. Lights without a profile or cookie return 1.
float lightProfile(LightData light, float3 fromLight, SamplerState samp)
{
    float m = 1.0;
    if (light.ies != kInvalid)
    {
        float cosT = clamp(dot(fromLight, light.direction), -1.0, 1.0);
        float phi = atan2(dot(fromLight, light.up), dot(fromLight, light.right));
        float2 uv = float2(phi * (0.5 / kPi) + 0.5, acos(cosT) / kPi);
        m *= texture2D(light.ies).SampleLevel(samp, uv, 0).r;
    }
    if (light.cookie != kInvalid)
    {
        float cosT = dot(fromLight, light.direction);
        if (cosT <= 1e-3)
            return 0.0;
        float2 t = float2(dot(fromLight, light.right), dot(fromLight, light.up)) / cosT * light.cookieScale;
        float2 uv = t * float2(0.5, -0.5) + 0.5;
        float edge = all(uv >= 0.0) && all(uv <= 1.0) ? 1.0 : 0.0;
        m *= edge * texture2D(light.cookie).SampleLevel(samp, uv, 0).r;
    }
    return m;
}

// ---- rectangles ------------------------------------------------------------------------------------------------------------

/// Corners of a rectangle light (counter-clockwise seen from the emitting side).
void rectCorners(LightData light, out float3 c[4])
{
    float3 r = light.right * light.halfWidth;
    float3 u = light.up * light.halfHeight;
    c[0] = light.position - r - u;
    c[1] = light.position + r - u;
    c[2] = light.position + r + u;
    c[3] = light.position - r + u;
}

float integrateEdge(float3 v1, float3 v2)
{
    float x = dot(v1, v2);
    float y = abs(x);
    float a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
    float b = 3.4175940 + (4.1616724 + y) * y;
    float v = a / b;
    float thetaOverSin = x > 0.0 ? v : 0.5 * rsqrt(max(1.0 - x * x, 1e-7)) - v;
    return cross(v1, v2).z * thetaOverSin;
}

/// Fraction of the cosine weighted hemisphere (form factor, 0..1) around the +Z axis covered by the polygon `p` (4 points in the
/// local frame, z up); the polygon is clipped to the horizon first.
float polygonFormFactor(float3 p[4])
{
    // Clip against z = 0 (Sutherland-Hodgman, at most 5 vertices).
    float3 v[5];
    int count = 0;
    for (int i = 0; i < 4; i++)
    {
        float3 a = p[i];
        float3 b = p[(i + 1) & 3];
        bool aIn = a.z >= 0.0;
        bool bIn = b.z >= 0.0;
        if (aIn)
            v[count++] = a;
        if (aIn != bIn)
        {
            float t = a.z / (a.z - b.z);
            v[count++] = a + (b - a) * t;
        }
    }
    if (count < 3)
        return 0.0;
    for (int k = 0; k < count; k++)
        v[k] = normalize(v[k]);
    float sum = 0.0;
    for (int e = 0; e < count; e++)
        sum += integrateEdge(v[e], v[(e + 1) % count]);
    return abs(sum) * (1.0 / (2.0 * kPi));
}

/// Outgoing radiance toward the viewer from a rectangle light: exact diffuse plus a representative point specular lobe.
float3 evalRectLight(BsdfInputs b, float3 position, LightData light)
{
    float3 lightNormal = light.direction;
    float3 toSurface = position - light.position;
    bool front = dot(toSurface, lightNormal) > 0.0;
    if (!front && (light.flags & 1u) == 0u)
        return float3(0, 0, 0);
    float3 corners[4];
    rectCorners(light, corners);
    // Local frame around the shading normal.
    float3 t = normalize(b.v - b.n * dot(b.v, b.n) + 1e-6 * float3(1, 0, 0));
    float3 bt = cross(b.n, t);
    float3 local[4];
    for (int i = 0; i < 4; i++)
    {
        float3 d = corners[i] - position;
        local[i] = float3(dot(d, t), dot(d, bt), dot(d, b.n));
    }
    float3 radiance = light.color;
    float3 result = b.diffuse * radiance * polygonFormFactor(local);

    // Specular: closest point of the rectangle to the reflection ray.
    float3 r = reflect(-b.v, b.n);
    float denom = dot(r, lightNormal);
    float3 rel = position - light.position;
    float3 q;
    if (abs(denom) > 1e-5)
    {
        float tHit = -dot(rel, lightNormal) / denom;
        q = position + r * max(tHit, 0.0);
    }
    else
    {
        q = light.position;
    }
    float2 plane = float2(dot(q - light.position, light.right), dot(q - light.position, light.up));
    plane = clamp(plane, -float2(light.halfWidth, light.halfHeight), float2(light.halfWidth, light.halfHeight));
    float3 point = light.position + light.right * plane.x + light.up * plane.y;
    float3 toLight = point - position;
    float dist = max(length(toLight), 1e-3);
    float3 l = toLight / dist;
    float nol = saturate(dot(b.n, l));
    float cosEmit = saturate(dot(-l, lightNormal));
    if ((light.flags & 1u) != 0u)
        cosEmit = abs(dot(-l, lightNormal));
    if (nol > 0.0 && cosEmit > 0.0)
    {
        float area = 4.0 * light.halfWidth * light.halfHeight;
        float sourceRadius = sqrt(area / kPi);
        float alphaWide = saturate(b.alpha + sourceRadius / (2.0 * dist));
        float normalization = sq(b.alpha / alphaWide);
        float3 h = normalize(b.v + l);
        float noh = saturate(dot(b.n, h));
        float voh = saturate(dot(b.v, h));
        float d = D_GGX(noh, alphaWide);
        float vis = V_SmithGGXCorrelated(b.nov, nol, b.alpha);
        float3 f = F_Schlick(b.f0, voh);
        float solidAngleCos = area * cosEmit / (dist * dist);
        result += d * vis * f * b.energy * normalization * radiance * solidAngleCos * nol;
    }
    return result;
}

// ---- spheres ----------------------------------------------------------------------------------------------------------------

/// Specular roughness widening and normalization of a spherical emitter of radius `radius` at distance `dist` (Karis).
float sphereSpecularNormalization(float alpha, float radius, float dist, out float alphaWide)
{
    alphaWide = saturate(alpha + radius / (2.0 * dist));
    return sq(alpha / alphaWide);
}

/// Direction toward the point of a sphere light that is closest to the reflection ray (the most representative point).
float3 sphereRepresentativeDirection(float3 position, float3 reflected, float3 lightPosition, float radius)
{
    float3 toLight = lightPosition - position;
    float3 centerToRay = dot(toLight, reflected) * reflected - toLight;
    float3 closest = toLight + centerToRay * saturate(radius / max(length(centerToRay), 1e-4));
    return normalize(closest);
}

/// Outgoing radiance of a point or spot light that has a size (`radius` > 0): diffuse from the light center, specular from the most
/// representative point of the emitter with the roughness widened by the emitter size.
float3 evalSphereLight(BsdfInputs b, float3 position, float3 lightPosition, float radius, float3 lightColor)
{
    float3 toLight = lightPosition - position;
    float dist = max(length(toLight), 1e-3);
    float3 lc = toLight / dist;
    float3 r = reflect(-b.v, b.n);
    float3 ls = sphereRepresentativeDirection(position, r, lightPosition, radius);
    float alphaWide;
    float norm = sphereSpecularNormalization(b.alpha, radius, dist, alphaWide);
    float3 h = normalize(b.v + ls);
    float nols = saturate(dot(b.n, ls));
    float noh = saturate(dot(b.n, h));
    float voh = saturate(dot(b.v, h));
    float3 specular = D_GGX(noh, alphaWide) * V_SmithGGXCorrelated(b.nov, max(nols, 1e-4), b.alpha) * F_Schlick(b.f0, voh) * b.energy * norm;
    float3 diffuse = b.diffuse / kPi * saturate(dot(b.n, lc));
    return (diffuse + specular * nols) * lightColor;
}
