// Perspective camera motion on a normalized shutter axis. Packed by nova/render/camera-motion.
struct ReferenceCameraRay
{
    float3 origin;
    float3 direction;
    float3 right;
    float3 up;
    float3 forward;
};

float3 referenceCameraNormalize(float3 value)
{
    float largest = max(abs(value.x), max(abs(value.y), abs(value.z)));
    return normalize(value / largest);
}

float4 referenceCameraLerp(float4 a, float4 b, float weight)
{
    precise float4 left = a * (1.0 - weight);
    precise float4 right = b * weight;
    precise float4 result = left + right;
    return result;
}

ReferenceCameraRay referenceCameraRay(StructuredBuffer<float4> keys, float2 ndc, float shutterSample)
{
    uint count = asuint(keys[0].x);
    uint lo = 0;
    uint hi = count - 1;
    float time = saturate(shutterSample);
    while (hi - lo > 1)
    {
        uint mid = (lo + hi) / 2;
        if (keys[1 + mid * 3].w <= time) lo = mid;
        else hi = mid;
    }
    float4 a = keys[1 + lo * 3];
    float4 b = keys[1 + hi * 3];
    float weight = hi == lo ? 0.0 : saturate((time - a.w) / (b.w - a.w));
    float3 position = referenceCameraLerp(a, b, weight).xyz;
    float4 targetFov = referenceCameraLerp(keys[2 + lo * 3], keys[2 + hi * 3], weight);
    float3 suppliedUp = referenceCameraNormalize(referenceCameraLerp(keys[3 + lo * 3], keys[3 + hi * 3], weight).xyz);
    float3 backward = referenceCameraNormalize(position - targetFov.xyz);
    float3 right = cross(suppliedUp, backward);
    if (dot(right, right) == 0.0)
    {
        if (abs(backward.z) == 1.0) backward.x += 0.0001;
        else backward.z += 0.0001;
        backward = referenceCameraNormalize(backward);
        right = cross(suppliedUp, backward);
    }
    right = referenceCameraNormalize(right);
    float3 up = cross(backward, right);
    float halfHeight = tan(targetFov.w * 0.008726646259971648);
    ReferenceCameraRay ray;
    ray.origin = position;
    ray.right = right;
    ray.up = up;
    ray.forward = -backward;
    ray.direction = referenceCameraNormalize(ray.forward + right * (ndc.x * keys[0].y * halfHeight) + up * (ndc.y * halfHeight));
    return ray;
}
