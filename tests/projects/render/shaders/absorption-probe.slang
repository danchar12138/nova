import nova.pbr;
struct Params
{
    DescriptorHandle<StructuredBuffer<float4>> inputs;
    DescriptorHandle<RWStructuredBuffer<float4>> output;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(32, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    StructuredBuffer<float4> inputs = p.inputs;
    RWStructuredBuffer<float4> output = p.output;
    uint count, stride;
    inputs.GetDimensions(count, stride);
    uint offset = id.x * 2;
    if (offset >= count) return;
    float4 data = inputs[offset];
    float distance = inputs[offset + 1].x;
    float3 sigma = volumeAbsorption(data.xyz, data.w);
    output[offset] = float4(sigma, 0);
    output[offset + 1] = float4(volumeTransmittance(sigma, distance), 0);
}
