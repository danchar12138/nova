// nova/vgeo: virtualized geometry data shared by the traversal, the raster pass and the material resolve.
// Layouts match native/asset/include/nova/asset/vgeo.h (VgCluster 64 bytes, VgMesh 80 bytes).
import nova.common;

static const uint kVgPageBytes = 131072u;
static const uint kVgVertexBytes = 20u;
static const uint kVgFlagFirstOutput = 1u;
static const uint kVgFlagLeaf = 2u;
static const uint kVgFlagRelaxed = 4u;
static const uint kVgNoPage = 0xffffffffu;
static const uint kInstanceVirtual = 64u;   // an InstanceData record of a virtual mesh: vertexBuffer = mesh index, indexBuffer = root cluster, pad0 = max scale (float)

struct VgCluster
{
    float4 bounds;       // sphere around the cluster's triangles
    float4 lodSphere;    // sphere of the producer group
    float lodError;      // object space error of this cluster against the finer clusters of its group
    uint counts;         // triangles | vertices << 8 | flags << 16
    uint offset;         // byte offset inside the page
    uint page;
    uint childStart;
    uint childCount;
    uint mesh;
    uint reserved;   // version 2: optional attributes, bit 0 UV1, 1 color, 2 tangent
};

struct VgVertex
{
    float3 position;
    float3 normal;
    float2 uv;
};

float3 vgOctDecode(uint packed)
{
    float2 e = float2(float(int(packed << 16) >> 16), float(int(packed) >> 16)) / 32767.0;
    float3 n = float3(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
    if (n.z < 0.0)
    {
        float2 s = float2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0);
        n.xy = (1.0 - abs(float2(n.y, n.x))) * s;
    }
    return normalize(n);
}

uint vgTriangleCount(VgCluster c) { return c.counts & 0xffu; }
uint vgVertexCount(VgCluster c) { return (c.counts >> 8) & 0xffu; }
uint vgFlags(VgCluster c) { return c.counts >> 16; }

/// Byte address of a cluster's data in the page pool, given the pool slot of its page.
uint vgClusterAddress(VgCluster c, uint slot) { return slot * kVgPageBytes + c.offset; }

VgVertex vgLoadVertex(ByteAddressBuffer pool, uint address, uint index)
{
    uint a = address + index * kVgVertexBytes;
    VgVertex v;
    v.position = asfloat(pool.Load3(a));
    v.normal = vgOctDecode(pool.Load(a + 12));
    uint uv = pool.Load(a + 16);
    v.uv = float2(f16tof32(uv & 0xffffu), f16tof32(uv >> 16));
    return v;
}

uint3 vgLoadTriangle(ByteAddressBuffer pool, uint address, uint vertexCount, uint tri)
{
    uint a = address + vertexCount * kVgVertexBytes + tri * 3u;
    uint2 w = pool.Load2(a & ~3u);
    uint sh = (a & 3u) * 8u;
    uint lo = (w.x >> sh) | (sh != 0u ? (w.y << (32u - sh)) : 0u);
    return uint3(lo & 255u, (lo >> 8) & 255u, (lo >> 16) & 255u);
}

/// Words of the table the resolve pass reads virtual geometry through (EnvData.virtualGeometry).
static const uint kVgTableClusters = 0u, kVgTablePageTable = 1u, kVgTablePool = 2u, kVgTableVisible = 3u, kVgTableInstances = 4u;

Vertex vgToVertex(VgVertex v)
{
    Vertex o;
    o.position = v.position;
    o.normal = v.normal;
    o.tangent = float4(0, 0, 0, 0);   // handed = 0: the resolve builds the tangent frame from screen space derivatives
    o.uv0 = v.uv;
    o.uv1 = float2(0, 0);
    o.color = float4(1, 1, 1, 1);
    return o;
}

#ifdef NOVA_VG_MATERIAL_STREAMS
// The 20-byte base vertex and the triangle offsets do not change. Optional streams follow the padded triangles.
uint vgAttributeAddress(VgCluster cl, uint address, uint index)
{
    uint stride = ((cl.reserved & 1u) ? 8u : 0u) + ((cl.reserved & 2u) ? 16u : 0u) + ((cl.reserved & 4u) ? 16u : 0u);
    return address + vgVertexCount(cl) * kVgVertexBytes + ((vgTriangleCount(cl) * 3u + 3u) & ~3u) + index * stride;
}

float4 vgVertexUv(ByteAddressBuffer pool, VgCluster cl, uint address, uint index)
{
    uint packed = pool.Load(address + index * kVgVertexBytes + 16u);
    float4 uv = float4(f16tof32(packed & 0xffffu), f16tof32(packed >> 16), 0, 0);
    if (cl.reserved & 1u) uv.zw = asfloat(pool.Load2(vgAttributeAddress(cl, address, index)));
    return uv;
}
#endif

Vertex vgMaterialVertex(ByteAddressBuffer pool, VgCluster cl, uint address, uint index)
{
    Vertex v = vgToVertex(vgLoadVertex(pool, address, index));
#ifdef NOVA_VG_MATERIAL_STREAMS
    uint a = vgAttributeAddress(cl, address, index);
    if (cl.reserved & 1u) { v.uv1 = asfloat(pool.Load2(a)); a += 8u; }
    if (cl.reserved & 2u) { v.color = asfloat(pool.Load4(a)); a += 16u; }
    if (cl.reserved & 4u) v.tangent = asfloat(pool.Load4(a));
#endif
    return v;
}

/// Shared visibility lookup for shading and single-pixel inspection. Returns instance and cluster indices.
uint2 vgVisibleInstance(ByteAddressBuffer table, uint visX, out InstanceData inst)
{
    StructuredBuffer<uint2> visible = DescriptorHandle<StructuredBuffer<uint2>>(uint2(table.Load(kVgTableVisible * 4), 0));
    StructuredBuffer<InstanceData> instances = DescriptorHandle<StructuredBuffer<InstanceData>>(uint2(table.Load(kVgTableInstances * 4), 0));
    uint2 entry = visible[(visX & 0x7fffffffu) - 1u];
    inst = instances[entry.x];
    return entry;
}

/// Reads the instance record and the three vertices of the triangle a virtual geometry visibility value (x has bit 31 set) points at.
void vgFetchTriangle(uint tableIndex, uint visX, uint tri, out InstanceData inst, out Vertex v0, out Vertex v1, out Vertex v2)
{
    ByteAddressBuffer table = rawBuffer(tableIndex);
    StructuredBuffer<VgCluster> clusters = DescriptorHandle<StructuredBuffer<VgCluster>>(uint2(table.Load(kVgTableClusters * 4), 0));
    StructuredBuffer<uint> pageTable = DescriptorHandle<StructuredBuffer<uint>>(uint2(table.Load(kVgTablePageTable * 4), 0));
    ByteAddressBuffer pool = rawBuffer(table.Load(kVgTablePool * 4));
    uint2 entry = vgVisibleInstance(table, visX, inst);
    VgCluster cl = clusters[entry.y];
    uint address = vgClusterAddress(cl, pageTable[cl.page]);
    uint vertexCount = vgVertexCount(cl);
    uint3 idx = vgLoadTriangle(pool, address, vertexCount, tri);
    v0 = vgMaterialVertex(pool, cl, address, idx.x);
    v1 = vgMaterialVertex(pool, cl, address, idx.y);
    v2 = vgMaterialVertex(pool, cl, address, idx.z);
}
