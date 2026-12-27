// Project pass between injection and integration. Preserve extinction, replace inscattering.
struct Params
{
    DescriptorHandle<Texture3D<float4>> medium;
    DescriptorHandle<RWTexture3D<float4>> edited;
    uint3 size;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(4, 4, 4)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id >= p.size)) return;
    Texture3D<float4> src = p.medium;
    float4 s = src.Load(int4(id, 0));
    p.edited[id] = float4(0, s.r, 0, s.a);
}
