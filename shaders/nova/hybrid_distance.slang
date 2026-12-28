// A single rough ray may alternate between the sky and a nearby object. Give
// REBLUR the shortest compatible path in a 5x5 patch while preserving the
// center's measured radiance. An 8x8 group cooperatively loads a two-pixel halo.
struct Params
{
    DescriptorHandle<Texture2D<float4>> signal;
    DescriptorHandle<Texture2D<float4>> normals;
    DescriptorHandle<Texture2D<float>> depth;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);
struct Guide
{
    float3 packed;
    float depth;
    float distance;
};
groupshared Guide tile[12][12];

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID, uint3 tid : SV_GroupThreadID)
{
    for (uint y = tid.y; y < 12; y += 8)
    for (uint x = tid.x; x < 12; x += 8)
    {
        int2 at = int2(id.xy - tid.xy) + int2(x, y) - 2;
        int3 pixel = int3(clamp(at, int2(0, 0), int2(p.size) - 1), 0);
        Guide g;
        g.packed = p.normals.Load(pixel).xyz;
        g.depth = p.depth.Load(pixel);
        g.distance = p.signal.Load(pixel).w;
        tile[y][x] = g;
    }
    GroupMemoryBarrierWithGroupSync();
    if (any(id.xy >= p.size)) return;
    float4 signal = p.signal.Load(int3(id.xy, 0));
    Guide center = tile[tid.y + 2][tid.x + 2];
    // NRD packs signed roughness in z. Leave room for half-float quantization
    // at the delta-lobe threshold. Empty pixels have view depth 1e30.
    if (abs(center.depth) < 1e29 && abs(center.packed.z * 2.0 - 1.0) > 0.041)
    {
        for (uint j = 0; j < 5; j++)
        for (uint i = 0; i < 5; i++)
        {
            Guide g = tile[tid.y + j][tid.x + i];
            float3 diff = g.packed - center.packed;
            if (abs(g.depth - center.depth) < 0.02 * abs(center.depth) && dot(diff, diff) < 0.001 && g.distance > 0.0)
                signal.w = min(signal.w, g.distance);
        }
    }
    p.output[id.xy] = signal;
}
