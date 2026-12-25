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
