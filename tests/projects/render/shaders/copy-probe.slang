struct Params
{
#ifdef ARRAY
    DescriptorHandle<Texture2DArray<float4>> source;
#elif defined(VOLUME)
    DescriptorHandle<Texture3D<float4>> source;
#else
    DescriptorHandle<Texture2D<float4>> source;
#endif
    DescriptorHandle<RWStructuredBuffer<float4>> output;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    RWStructuredBuffer<float4> output = p.output;
    uint index = 0;
    for (uint level = 0; level < 3; level++)
    {
        uint2 last = max(uint2(5, 3) >> level, 1u) - 1u;
#ifdef ARRAY
        Texture2DArray<float4> source = p.source;
        for (uint layer = 0; layer < 3; layer++) output[index++] = source.Load(int4(last, layer, level));
#elif defined(VOLUME)
        Texture3D<float4> source = p.source;
        for (uint z = 0; z < (4u >> level); z++) output[index++] = source.Load(int4(last, z, level));
#else
        Texture2D<float4> source = p.source;
        output[index++] = source.Load(int3(last, level));
#endif
    }
}
