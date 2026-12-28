// Does nothing: dispatching it with the hybrid targets as read-write parameters makes the GPU layer put them in the unordered access state,
// which the resolve pass needs because it reaches them through the table (nova/hybrid).
struct Params
{
    DescriptorHandle<RWTexture2D<float4>> t0;
    DescriptorHandle<RWTexture2D<float4>> t1;
    DescriptorHandle<RWTexture2D<float4>> t2;
    DescriptorHandle<RWTexture2D<float4>> t3;
    DescriptorHandle<RWTexture2D<float4>> t4;
    DescriptorHandle<RWTexture2D<float4>> t5;
    DescriptorHandle<RWTexture2D<float4>> t6;
    DescriptorHandle<RWTexture2D<float4>> t7;
    DescriptorHandle<RWTexture2D<float4>> penumbra;
    DescriptorHandle<RWTexture2D<float4>> sun;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
}
