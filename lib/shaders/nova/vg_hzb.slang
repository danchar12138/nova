// nova/vg_hzb: the occlusion pyramid of the virtualized geometry traversal. Level 0 is half the size of the depth buffer; every texel holds the
// FARTHEST depth of its 2x2 block (reverse z: the minimum). A cluster whose nearest point is farther than that value in all the texels it covers
// is hidden. Source level 0 reads the depth buffer; the next levels read the level before.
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
    p.output[id.xy] = min(min(a, b), min(c, d));
}
