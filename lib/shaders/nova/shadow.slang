// Cascaded shadow map depth pass: draws the casters of one instance into one cascade of the sun's shadow maps.
// Vertices are pulled like in nova/visibility.slang; depth is ordinary (less wins), the projection is orthographic.
import nova.common;
import nova.shadowdata;

struct Params
{
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    uint cascade;
};
ConstantBuffer<Params> p : register(b0);

struct VsOut
{
    float4 position : SV_Position;
    float2 uv : TEXCOORD0;
    nointerpolation uint instance : TEXCOORD1;
};

[shader("vertex")]
VsOut vsMain(uint vertexId : SV_VertexID, uint instance : INSTANCE)
{
    InstanceData inst = p.instances[instance];
    uint vertexIndex = rawBuffer(inst.indexBuffer).Load(vertexId * 4);
    Vertex v = loadVertex(rawBuffer(inst.vertexBuffer), vertexIndex);
    ShadowData s = p.shadow[0];
    VsOut o;
    o.position = mul(s.viewProj[p.cascade], mul(inst.world, float4(v.position, 1.0)));
    o.uv = v.uv0;
    o.instance = instance;
    return o;
}

[shader("pixel")]
void psMain(VsOut i)
{
    InstanceData inst = p.instances[i.instance];
    MaterialData m = p.materials[inst.material];
    if (m.alphaCutoff > 0.0)
    {
        float alpha = m.baseColor.a;
        if (m.tex[kTexBaseColor] != kInvalid)
        {
            float4 s = m.uvTransform[kTexBaseColor];
            alpha *= texture2D(m.tex[kTexBaseColor]).Sample(samplerState(m.sampler[kTexBaseColor]), i.uv * s.xy + s.zw).a;
        }
        if (alpha < m.alphaCutoff)
            discard;
    }
}
