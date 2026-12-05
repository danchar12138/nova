// nova/hiz: one level of the Hi-Z pyramid of the depth buffer for the screen space reflections (nova/ssr.slang). The depth is reverse z,
// so the nearest surface of a 2x2 block is the maximum.
struct Params
{
    DescriptorHandle<Texture2D<float>> source;
    DescriptorHandle<RWTexture2D<float>> output;
    uint2 srcSize;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    int2 base = int2(id.xy) * 2;
    int2 hi = int2(p.srcSize) - 1;
    float a = p.source.Load(int3(min(base, hi), 0));
    float b = p.source.Load(int3(min(base + int2(1, 0), hi), 0));
    float c = p.source.Load(int3(min(base + int2(0, 1), hi), 0));
    float d = p.source.Load(int3(min(base + int2(1, 1), hi), 0));
    p.output[id.xy] = max(max(a, b), max(c, d));
}
