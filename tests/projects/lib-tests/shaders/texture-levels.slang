struct Params
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<SamplerState> sampling;
    DescriptorHandle<RWStructuredBuffer<float4>> output;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    Texture2D<float4> source = p.source;
    SamplerState sampling = p.sampling;
    RWStructuredBuffer<float4> output = p.output;
    uint w, h, mips;
    source.GetDimensions(0, w, h, mips);
    output[0] = float4(w, h, mips, 0);
    output[1] = source.SampleLevel(sampling, float2(1.25, -0.25), 20);
}
