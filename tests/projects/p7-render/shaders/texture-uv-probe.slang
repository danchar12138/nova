import nova.common;
import nova.surface;
struct Params {
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<RWStructuredBuffer<float4>> output;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(1,1,1)]
void main(uint3 id : SV_DispatchThreadID) {
    uint slot = id.x / 2u;
    MaterialData m = p.materials[id.x];
    if (id.x >= 22u) { m = matCoatNormalData(m); slot = kTexNormal; }
    else if (id.x >= 20u) { m = matMetalnessData(m); slot = kTexMetalRough; }
    p.output[id.x] = sampleSlotRaw(m, slot, float4(0.25,0.5,0.75,0.5), float4(0), float4(0), float4(1));
}
