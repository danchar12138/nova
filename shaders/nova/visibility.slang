// Visibility buffer pass (vertex path): draws every triangle of one instance and stores (instance index, triangle index)
// per pixel in an rg32uint or packed r32uint target (x = instance + 1, so the cleared value 0 means empty). Vertices are pulled from bindless buffers; there are no vertex or index buffers
// bound. Depth is reverse Z (greater wins). Back faces are discarded in the pixel shader unless the instance is double
// sided, so one pipeline serves every cull mode.
import nova.common;
#ifdef NOVA_PACKED_VISIBILITY
import nova.coverage;
typedef uint VisibilityID;
#else
typedef uint2 VisibilityID;
#endif

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
#ifdef NOVA_PACKED_VISIBILITY
    uint instanceBits;
#endif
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
    FrameData f = p.frame[0];
    VsOut o;
    o.position = mul(f.viewProj, mul(inst.world, float4(v.position, 1.0)));
    o.uv = float4(v.uv0, v.uv1);
    o.instance = instance;
#ifdef NOVA_VERTEX_ALPHA
    o.vertexAlpha = v.color.a;
#endif
    return o;
}

[shader("pixel")]
VisibilityID psMain(VsOut i, uint primitiveId : SV_PrimitiveID, bool frontFace : SV_IsFrontFace) : SV_Target
{
    InstanceData inst = p.instances[i.instance];
    bool doubleSided = (inst.flags & kInstanceDoubleSided) != 0;
    bool mirrored = (inst.flags & kInstanceMirrored) != 0;
    bool backSide = (inst.flags & kInstanceBackSide) != 0;
    bool facing = (frontFace != mirrored);   // the triangle faces the camera (after mirroring)
    if (!doubleSided && (backSide ? facing : !facing))
        discard;
#ifdef NOVA_VERTEX_ALPHA
    if (!matPassesCutout(p.materials[inst.material], i.uv, i.vertexAlpha)) discard;
#else
    if (!matPassesCutout(p.materials[inst.material], i.uv)) discard;
#endif
    uint2 key = uint2(i.instance + 1, primitiveId);
#ifdef NOVA_PACKED_VISIBILITY
    return packCoverageID(key, p.instanceBits);
#else
    return key;
#endif
}
