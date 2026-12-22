import nova.refcamera;

struct Params
{
    DescriptorHandle<StructuredBuffer<float4>> keys;
    DescriptorHandle<RWStructuredBuffer<float4>> output;
};
ConstantBuffer<Params> p : register(b0);

[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= 3) return;
    StructuredBuffer<float4> keys = p.keys;
    RWStructuredBuffer<float4> output = p.output;
    ReferenceCameraRay ray = referenceCameraRay(keys, float2(1, 0), float(id.x) * 0.5);
    uint offset = id.x * 5;
    output[offset] = float4(ray.origin, 1);
    output[offset + 1] = float4(ray.direction, 0);
    output[offset + 2] = float4(ray.right, 0);
    output[offset + 3] = float4(ray.up, 0);
    output[offset + 4] = float4(ray.forward, 0);
}
