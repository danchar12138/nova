struct Params
{
#ifdef NOVA_SAMPLER_VOLUME
    DescriptorHandle<Texture3D<float4>> source;
#else
    DescriptorHandle<Texture2D<float4>> source;
#endif
    DescriptorHandle<SamplerState> sampling;
    DescriptorHandle<RWStructuredBuffer<float4>> output;
    float3 uv;
    float gradient;
    float lod;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
#ifdef NOVA_SAMPLER_VOLUME
    Texture3D<float4> source = p.source;
#else
    Texture2D<float4> source = p.source;
#endif
    SamplerState sampling = p.sampling;
    RWStructuredBuffer<float4> output = p.output;
#ifdef NOVA_SAMPLER_VOLUME
    output[0] = source.SampleLevel(sampling, p.uv, p.lod);
    output[1] = output[0];
#else
    output[0] = source.SampleLevel(sampling, p.uv.xy, p.lod);
    output[1] = source.SampleGrad(sampling, p.uv.xy, float2(p.gradient, 0), float2(0, p.gradient));
#endif
}
