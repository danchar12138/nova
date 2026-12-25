// Average independent images, in submission order. Only the final input can alias output.
struct Params
{
    DescriptorHandle<StructuredBuffer<uint>> sources;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    uint count;
    uint inPlace;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    float4 sum = 0;
    for (uint i = 0; i < p.count - p.inPlace; i++)
    {
        Texture2D<float4> src = DescriptorHandle<Texture2D<float4>>(uint2(p.sources[i], 0));
        float4 c = src.Load(int3(id.xy, 0));
        if (all(isfinite(c))) sum += c;
    }
    if (p.inPlace != 0)
    {
        float4 c = p.output[id.xy];
        if (all(isfinite(c))) sum += c;
    }
    p.output[id.xy] = sum / float(p.count);
}
