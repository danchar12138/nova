import nova.common;
import nova.rtscene;
struct Params { DescriptorHandle<StructuredBuffer<MaterialData>> materials; DescriptorHandle<StructuredBuffer<float4>> uvs; DescriptorHandle<RWStructuredBuffer<float4>> output; };
ConstantBuffer<Params> p : register(b0);
[numthreads(32, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    StructuredBuffer<MaterialData> materials = p.materials; StructuredBuffer<float4> uvs = p.uvs; RWStructuredBuffer<float4> output = p.output;
    uint count, stride; materials.GetDimensions(count, stride); if (id.x >= count) return;
    MaterialData m = materials[id.x]; float2 uv = uvs[id.x].xy;
    float4 mr = sampleSlot0(m, kTexMetalRough, uv, float4(1, 1, 1, 1));

    output[id.x] = float4(m.roughness * mr.g, m.metalness * mr.b, matNormalScale(m));
}
