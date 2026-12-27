struct Params
{
    DescriptorHandle<Texture2D<float4>> image;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> samplerState;
    uint2 extent, origin, size;
    uint multiple;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8,8,1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.extent)) return;
    uint2 at = id.xy - p.origin;
    float4 color = float4(0,0,0,1);
    if (all(at < p.size))
    {
        Texture2D<float4> src = p.image;
        if (p.multiple != 0) color = src.Load(int3(at / p.multiple, 0));
        else color = src.SampleLevel(p.samplerState, (float2(at) + 0.5) / float2(p.size), 0);
    }
    p.output[id.xy] = color;
}
