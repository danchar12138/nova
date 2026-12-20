// Virtualized geometry raster pass: one mesh shader group per visible cluster (up to 128 vertices and 128 triangles, read straight from the page
// pool) writes the visibility buffer of the renderer: x = 0x80000000 | (visible index + 1), y = triangle index inside the cluster.
// The material resolve (nova/resolve.slang) turns that back into a surface.
import nova.common;
import nova.vgeo;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<VgCluster>> clusters;
    DescriptorHandle<ByteAddressBuffer> pool;
    DescriptorHandle<StructuredBuffer<uint2>> visible;
    DescriptorHandle<StructuredBuffer<uint>> pageTable;
    DescriptorHandle<StructuredBuffer<uint>> counters;
#ifdef NOVA_VG_MATERIAL_STREAMS
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
#endif
    uint pass;   // 0: the clusters of the first traversal pass, 1: the ones the second pass added
};
ConstantBuffer<Params> p : register(b0);

struct PrimOut
{
    uint id : SV_PrimitiveID;   // a mesh shader pipeline gets no implicit primitive id: the triangle index in the cluster is written here
};

struct VsOut
{
    float4 position : SV_Position;
    nointerpolation uint cluster : TEXCOORD0;
#ifdef NOVA_VG_MATERIAL_STREAMS
    float4 uv : TEXCOORD1;
#ifdef NOVA_VERTEX_ALPHA
    float vertexAlpha : TEXCOORD2;
#endif
#endif
};

[shader("mesh")]
[numthreads(128, 1, 1)]
[outputtopology("triangle")]
void meshMain(uint tid : SV_GroupIndex, uint3 gid : SV_GroupID, out vertices VsOut verts[128], out indices uint3 tris[128], out primitives PrimOut prims[128])
{
    uint split = p.counters[9];
    uint base = p.pass == 0 ? 0u : split;
    uint end = p.pass == 0 ? split : p.counters[2];
    uint index = base + gid.y * 65535u + gid.x;
    uint vertexCount = 0;
    uint triangleCount = 0;
    uint2 entry = uint2(0, 0);
    VgCluster cl = (VgCluster)0;
    uint slot = kVgNoPage;
    if (index < end)
    {
        entry = p.visible[index];
        cl = p.clusters[entry.y];
        slot = p.pageTable[cl.page];
        if (slot != kVgNoPage)
        {
            vertexCount = vgVertexCount(cl);
            triangleCount = vgTriangleCount(cl);
        }
    }
    // Only one call: groups without a drawable cluster output nothing.
    SetMeshOutputCounts(vertexCount, triangleCount);
    ByteAddressBuffer pool = p.pool;
    uint address = vgClusterAddress(cl, slot);
    if (tid < vertexCount)
    {
        InstanceData inst = p.instances[entry.x];
        FrameData f = p.frame[0];
        float3 position = asfloat(pool.Load3(address + tid * kVgVertexBytes));
        verts[tid].position = mul(f.viewProj, mul(inst.world, float4(position, 1.0)));
        verts[tid].cluster = index + 1;
#ifdef NOVA_VG_MATERIAL_STREAMS
        verts[tid].uv = vgVertexUv(pool, cl, address, tid);
#ifdef NOVA_VERTEX_ALPHA
        uint color = vgAttributeAddress(cl, address, tid) + ((cl.reserved & 1u) ? 8u : 0u);
        verts[tid].vertexAlpha = (cl.reserved & 2u) ? asfloat(pool.Load(color + 12u)) : 1.0;
#endif
#endif
    }
    if (tid < triangleCount)
    {
        tris[tid] = vgLoadTriangle(pool, address, vertexCount, tid);
        prims[tid].id = tid;
    }
}

[shader("pixel")]
uint2 psMain(VsOut i, uint primitiveId : SV_PrimitiveID, bool frontFace : SV_IsFrontFace) : SV_Target0
{
    InstanceData inst = p.instances[p.visible[i.cluster - 1].x];
    bool doubleSided = (inst.flags & kInstanceDoubleSided) != 0;
    bool mirrored = (inst.flags & kInstanceMirrored) != 0;
    bool backSide = (inst.flags & kInstanceBackSide) != 0;
    bool facing = (frontFace != mirrored);
    if (!doubleSided && (backSide ? facing : !facing))
        discard;
#ifdef NOVA_VG_MATERIAL_STREAMS
#ifdef NOVA_VERTEX_ALPHA
    if (!matPassesCutout(p.materials[inst.material], i.uv, i.vertexAlpha)) discard;
#else
    if (!matPassesCutout(p.materials[inst.material], i.uv)) discard;
#endif
#endif
    return uint2(0x80000000u | i.cluster, primitiveId);
}
