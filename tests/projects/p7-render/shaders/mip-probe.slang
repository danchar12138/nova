struct Params
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<RWStructuredBuffer<float4>> output;
    uint level;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    Texture2D<float4> source = p.source;
    RWStructuredBuffer<float4> output = p.output;
    output[0] = source.Load(int3(0, 0, p.level));
}
