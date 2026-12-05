// Virtualized geometry traversal (see docs/architecture/vgeo.md). Every visible virtual instance starts with the root cluster of its mesh in a
// queue; one pass per DAG level pops the clusters of a queue, drops the ones outside the frustum, and decides by the screen space error of
// the producer group: accurate enough -> the cluster is drawn (appended to `visible`), otherwise the clusters the group consumed (the finer
// level) go to the next queue. The first output cluster of a group expands it, so every group is expanded once. A group is only refined when
// the page that holds its inputs is resident; otherwise the coarser cluster is drawn and the page is requested through `feedback`.
//
// counters (uint): [0] queue A count, [1] queue B count, [2] visible count, [3] overflow, [4] visited, [5] frustum culled, [6] blocked by a
// missing page, [7] triangles drawn.
// feedback (uint, 2 per page): [2p] frame the page was drawn in (frameIndex + 1), [2p+1] float bits of the largest pixel error that wanted the page.
import nova.common;
import nova.vgeo;

struct Params
{
    DescriptorHandle<StructuredBuffer<VgCluster>> clusters;
    DescriptorHandle<StructuredBuffer<uint>> children;
    DescriptorHandle<StructuredBuffer<uint>> pageTable;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<float4>> planes;
    DescriptorHandle<RWStructuredBuffer<uint2>> queueIn;
    DescriptorHandle<RWStructuredBuffer<uint2>> queueOut;
    DescriptorHandle<RWStructuredBuffer<uint>> counters;
    DescriptorHandle<RWStructuredBuffer<uint2>> visible;
    DescriptorHandle<RWStructuredBuffer<uint>> feedback;
    DescriptorHandle<RWStructuredBuffer<uint>> args;   // [0..2] dispatch arguments of the next traverse, [4..6] mesh shader arguments of the raster pass
    uint instanceCount;
    uint queueCapacity;
    uint visibleCapacity;
    uint src;          // counter index of the queue being read
    uint dst;          // counter index of the queue being written
    uint pageCount;
    float errorPixels; // draw a cluster when its error projects to at most this many pixels
};
ConstantBuffer<Params> p : register(b0);

bool sphereInFrustum(float3 center, float radius)
{
    for (uint i = 0; i < 6; i++)
    {
        float4 pl = p.planes[i];
        if (dot(pl.xyz, center) + pl.w < -radius)
            return false;
    }
    return true;
}

[shader("compute")]
[numthreads(64, 1, 1)]
void beginFrame(uint3 id : SV_DispatchThreadID)
{
    RWStructuredBuffer<uint> counters = p.counters;
    if (id.x < 8)
        counters[id.x] = 0;
    if (id.x < p.pageCount)
    {
        RWStructuredBuffer<uint> feedback = p.feedback;
        feedback[id.x * 2 + 1] = 0;
    }
}

/// One thread per virtual instance: frustum test of the instance sphere, then the root cluster goes into queue A.
[shader("compute")]
[numthreads(64, 1, 1)]
void seed(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.instanceCount)
        return;
    InstanceData inst = p.instances[id.x];
    if (!sphereInFrustum(inst.bounds.xyz, inst.bounds.w))
        return;
    RWStructuredBuffer<uint> counters = p.counters;
    uint slot;
    InterlockedAdd(counters[p.dst], 1, slot);
    if (slot >= p.queueCapacity)
    {
        InterlockedOr(counters[3], 1);
        return;
    }
    RWStructuredBuffer<uint2> q = p.queueOut;
    q[slot] = uint2(id.x, inst.indexBuffer);
}

/// Computes the group count of the next traverse from the size of the queue it reads and empties the queue it writes.
[shader("compute")]
[numthreads(1, 1, 1)]
void prepare(uint3 id : SV_DispatchThreadID)
{
    RWStructuredBuffer<uint> counters = p.counters;
    uint n = min(counters[p.src], p.queueCapacity);
    RWStructuredBuffer<uint> args = p.args;
    args[0] = (n + 63) / 64;
    args[1] = 1;
    args[2] = 1;
    counters[p.dst] = 0;
}

[shader("compute")]
[numthreads(64, 1, 1)]
void traverse(uint3 id : SV_DispatchThreadID)
{
    RWStructuredBuffer<uint> counters = p.counters;
    if (id.x >= min(counters[p.src], p.queueCapacity))
        return;
    RWStructuredBuffer<uint2> qIn = p.queueIn;
    uint2 item = qIn[id.x];
    InstanceData inst = p.instances[item.x];
    VgCluster cl = p.clusters[item.y];
    FrameData f = p.frame[0];
    InterlockedAdd(counters[4], 1);

    float scale = asfloat(inst.pad0);
    float3 groupCenter = mul(inst.world, float4(cl.lodSphere.xyz, 1.0)).xyz;
    float groupRadius = cl.lodSphere.w * scale;
    if (!sphereInFrustum(groupCenter, groupRadius))
    {
        InterlockedAdd(counters[5], 1);
        return;
    }

    // Screen space error of the producer group: pixels per world unit at the nearest point of its sphere.
    float pixelsPerUnit = f.proj[1][1] * f.screen.y * 0.5;
    float dist = max(length(groupCenter - f.cameraPosition.xyz) - groupRadius, f.cameraPosition.w);
    float errorPx = cl.lodError * scale * pixelsPerUnit / dist;
    uint flags = vgFlags(cl);
    bool refine = cl.childCount > 0 && errorPx > p.errorPixels;
    if (refine)
    {
        uint childPage = p.clusters[p.children[cl.childStart]].page;
        if (p.pageTable[childPage] == kVgNoPage)
        {
            // The finer level is not in memory: ask for it, draw this cluster meanwhile.
            RWStructuredBuffer<uint> feedback = p.feedback;
            InterlockedMax(feedback[childPage * 2 + 1], asuint(errorPx));
            InterlockedAdd(counters[6], 1);
            refine = false;
        }
    }
    if (refine)
    {
        if ((flags & kVgFlagFirstOutput) != 0)
        {
            uint first;
            InterlockedAdd(counters[p.dst], cl.childCount, first);
            RWStructuredBuffer<uint2> qOut = p.queueOut;
            if (first + cl.childCount > p.queueCapacity)
            {
                InterlockedOr(counters[3], 1);
                return;
            }
            for (uint k = 0; k < cl.childCount; k++)
                qOut[first + k] = uint2(item.x, p.children[cl.childStart + k]);
        }
        return;
    }
    // Drawn: tighter test with the cluster's own sphere.
    float3 center = mul(inst.world, float4(cl.bounds.xyz, 1.0)).xyz;
    if (!sphereInFrustum(center, cl.bounds.w * scale))
    {
        InterlockedAdd(counters[5], 1);
        return;
    }
    if (p.pageTable[cl.page] == kVgNoPage)
    {
        // The page of a coarse cluster was evicted while the object moved away: ask for it with top priority (a hole for a few frames).
        RWStructuredBuffer<uint> feedback = p.feedback;
        InterlockedMax(feedback[cl.page * 2 + 1], asuint(1.0e9));
        InterlockedAdd(counters[6], 1);
        return;
    }
    uint v;
    InterlockedAdd(counters[2], 1, v);
    if (v >= p.visibleCapacity)
    {
        InterlockedOr(counters[3], 1);
        return;
    }
    RWStructuredBuffer<uint2> visible = p.visible;
    visible[v] = uint2(item.x, item.y);
    RWStructuredBuffer<uint> feedback = p.feedback;
    feedback[cl.page * 2] = f.frameIndex + 1;
    InterlockedAdd(counters[7], vgTriangleCount(cl));
}

[shader("compute")]
[numthreads(1, 1, 1)]
void finish(uint3 id : SV_DispatchThreadID)
{
    RWStructuredBuffer<uint> counters = p.counters;
    uint n = min(counters[2], p.visibleCapacity);
    RWStructuredBuffer<uint> args = p.args;
    // Mesh shader grids are limited to 65535 groups per dimension: the raster pass flattens (x, y) again.
    args[4] = min(n, 65535u);
    args[5] = max(1u, (n + 65534u) / 65535u);
    args[6] = 1;
}
