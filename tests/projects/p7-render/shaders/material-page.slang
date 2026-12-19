struct Params
{
    DescriptorHandle<RWTexture2D<float4>> pool;
    uint2 tile;
    float metalness;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    RWTexture2D<float4> pool = p.pool;
    pool[p.tile + id.xy] = float4(0, 0, p.metalness, 1);
}
