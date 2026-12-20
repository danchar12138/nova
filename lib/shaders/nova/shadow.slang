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
    float4 uv : TEXCOORD0;
    nointerpolation uint instance : TEXCOORD1;
#ifdef NOVA_VERTEX_ALPHA
    float vertexAlpha : TEXCOORD2;
#endif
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
    o.uv = float4(v.uv0, v.uv1);
    o.instance = instance;
#ifdef NOVA_VERTEX_ALPHA
    o.vertexAlpha = v.color.a;
#endif
    return o;
}

[shader("pixel")]
void psMain(VsOut i)
{
    InstanceData inst = p.instances[i.instance];
#ifdef NOVA_VERTEX_ALPHA
    if (!matPassesCutout(p.materials[inst.material], i.uv, i.vertexAlpha)) discard;
#else
    if (!matPassesCutout(p.materials[inst.material], i.uv)) discard;
#endif
}
