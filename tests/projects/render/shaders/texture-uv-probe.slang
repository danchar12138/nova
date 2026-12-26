import nova.common;
import nova.surface;
import nova.pbr;
struct Params {
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<RWStructuredBuffer<float4>> output;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(1,1,1)]
void main(uint3 id : SV_DispatchThreadID) {
    uint slot = id.x / 2u;
    MaterialData m = p.materials[id.x];
    if (id.x >= 24u) { m = matFrameView(m, m.layerViews[slot - 12u]); slot = kTexNormal; }
    else if (id.x >= 22u) { m = matCoatNormalData(m); slot = kTexNormal; }
    else if (id.x >= 20u) { m = matMetalnessData(m); slot = kTexMetalRough; }
    p.output[id.x] = sampleSlotRaw(m, slot, float4(0.25,0.5,0.75,0.5), float4(0), float4(0), float4(1));
}

[numthreads(1,1,1)]
void layers(uint3 id : SV_DispatchThreadID) {
    MaterialData m = p.materials[0];
    Surface s = surfaceDefaults();
    s.coatWeight = m.coatWeight;
    s.coatRoughness = m.coatRoughness;
    applyMaterialExt(m, float3(1,0,0), float3(0,1,0), s);
    float t = applyMaterialLayerTextures(m, float4(0.25,0.5,0.75,0.5), float4(0), float4(0), s);
    p.output[0] = float4(s.coatWeight, s.coatRoughness, s.thinFilm, s.specularWeight);
    p.output[1] = float4(s.sheenColor, s.sheenRoughness);
    p.output[2] = float4(t, 0, 0, 0);
    p.output[3] = float4(s.transmissionThickness, s.specularColor.r, s.thinFilmThickness, s.thinFilm);
}
