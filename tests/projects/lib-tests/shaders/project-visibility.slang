import nova.shadowdata;

struct Params
{
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<RWStructuredBuffer<float4>> output;
    float depth;
};
ConstantBuffer<Params> p : register(b0);

[numthreads(1,1,1)]
void main(uint3 id : SV_DispatchThreadID)
{
    float3 point = float3(0, 0, -5);
    float3 normal = float3(0, 0, 1);
    RWStructuredBuffer<float4> output = p.output;
    output[0] = float4(sunShadow(p.shadow, point, normal, p.depth, float2(0), 0, 0.00465),
                       sunShadowLite(p.shadow, point, normal, p.depth, float2(0), 0),
                       sunShadow(p.shadow, float3(0,0,-12), normal, 12.0, float2(0), 0, 0.00465),
                       sunShadow(p.shadow, point, normal, 14.0, float2(0), 0, 0.00465));
}

// Fixed world grid. Only the camera and its cascade projections move between frames.
[numthreads(8,8,1)]
void grid(uint3 id : SV_DispatchThreadID)
{
    float2 xy = (float2(id.xy) + 0.5) / 32.0 - 2.0;
    float3 point = float3(xy, -5);
    float3 normal = float3(0, 0, 1);
    RWStructuredBuffer<float4> output = p.output;
    output[id.y * 128 + id.x] = float4(sunShadow(p.shadow, point, normal, p.depth, id.xy, 0, 0.00465),
        sunShadowLite(p.shadow, point, normal, p.depth, id.xy, 0), 0, 0);
}

// The top and right edges of a flat caster lie exactly on texel boundaries. Sweep the
// receiver across both, changing only the sampling phase between rows.
[numthreads(8,8,1)]
void edges(uint3 id : SV_DispatchThreadID)
{
    ShadowData s = p.shadow[0];
    float offset = (float(id.x) - 127.5) / 16.0 * s.texelWorld;
    float3 a = float3(offset, -1, -5), b = float3(-1, offset, -5), n = float3(0,0,1);
    float2 pixel = float2(id.x, 0);
    const float radii[] = { 1.5, 1.8, 2.0, 4.0, 8.0 };
    float angle = atan(radii[id.z] * s.texelWorld / 4.0);
    RWStructuredBuffer<float4> output = p.output;
    output[(id.z * 32 + id.y) * 256 + id.x] = float4(
        sunShadow(p.shadow, a, n, p.depth, pixel, id.y, angle), sunShadow(p.shadow, b, n, p.depth, pixel, id.y, angle),
        sunShadowLite(p.shadow, a, n, p.depth, pixel, id.y), sunShadowLite(p.shadow, b, n, p.depth, pixel, id.y));
}

// The receiver spans eight texels on each axis. The light travels along -Z.
[numthreads(8,8,1)]
void inclined(uint3 id : SV_DispatchThreadID)
{
    ShadowData s = p.shadow[0];
    float angle = p.depth;
    float2 axis = float2(cos(angle), sin(angle));
    float2 xy = (float2(id.xy) - 31.5) * s.texelWorld / 8.0;
    float3 point = float3(xy, -5.0 - 3.0 * dot(xy, axis));
    float3 n = normalize(float3(axis * 3.0, 1.0));
    RWStructuredBuffer<float4> output = p.output;
    output[id.y * 64 + id.x] = float4(
        sunShadowLite(p.shadow, point, n, 5, id.xy, id.y),
        sunShadow(p.shadow, point, n, 5, id.xy, id.y, 0.00465),
        sunShadow(p.shadow, point, n, 5, id.xy, id.y, 0.13),
        sunShadow(p.shadow, point, n, 5, id.xy, id.y + 17, 0.13));
}

// Move a receiver through a penumbra. Each row samples another position along the edge.
[numthreads(8,8,1)]
void oblique(uint3 id : SV_DispatchThreadID)
{
    ShadowData s = p.shadow[0];
    float2 axis = float2(cos(p.depth), sin(p.depth));
    float2 xy = axis * ((float(id.x) - 63.5) / 6.0) + float2(-axis.y, axis.x) * (float(id.y) - 15.5);
    float3 point = float3(xy * s.texelWorld, -5);
    float angle = atan(8.0 * s.texelWorld / 4.0);
    RWStructuredBuffer<float4> output = p.output;
    float4 result;
    [unroll] for (uint i = 0; i < 4; ++i)
        result[i] = sunShadow(p.shadow, point, float3(0,0,1), 5, id.xy, 11*i, angle);
    output[id.y * 128 + id.x] = result;
}
