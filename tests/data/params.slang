struct Params
{
    DescriptorHandle<RWTexture2D<float4>> outTex;
    uint2 size;
    float time;
    DescriptorHandle<Texture2D<float4>> src;
    DescriptorHandle<SamplerState> samp;
    float4x4 transform;
    float weights[3];
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    float4 c = p.src.Sample(p.samp, float2(id.xy) / float2(p.size));
    p.outTex[id.xy] = c + float4(float2(id.xy) / float2(p.size), sin(p.time) * p.weights[1], 1) * p.transform[0][0];
}
