// Visibility buffer pass (vertex path): draws every triangle of one instance and stores (instance index, triangle index)
// per pixel in an rg32uint target (x = instance + 1, so the cleared value 0 means empty). Vertices are pulled from bindless buffers; there are no vertex or index buffers
// bound. Depth is reverse Z (greater wins). Back faces are discarded in the pixel shader unless the instance is double
// sided, so one pipeline serves every cull mode.
import nova.common;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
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
    FrameData f = p.frame[0];
    VsOut o;
    o.position = mul(f.viewProj, mul(inst.world, float4(v.position, 1.0)));
    o.uv = v.uv0;
    o.instance = instance;
    return o;
}

[shader("pixel")]
uint2 psMain(VsOut i, uint primitiveId : SV_PrimitiveID, bool frontFace : SV_IsFrontFace) : SV_Target
{
    InstanceData inst = p.instances[i.instance];
    bool doubleSided = (inst.flags & kInstanceDoubleSided) != 0;
    bool mirrored = (inst.flags & kInstanceMirrored) != 0;
    bool backSide = (inst.flags & kInstanceBackSide) != 0;
    bool facing = (frontFace != mirrored);   // the triangle faces the camera (after mirroring)
    if (!doubleSided && (backSide ? facing : !facing))
        discard;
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
    return uint2(i.instance + 1, primitiveId);
}
