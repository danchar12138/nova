// Virtualized geometry traversal. Every visible virtual instance starts with the root cluster of its mesh in a
// queue; one pass per DAG level pops the clusters of a queue, drops the ones outside the frustum or hidden behind the depth pyramid, and decides
// by the screen space error of the producer group: accurate enough -> the cluster is drawn (appended to `visible`), otherwise the clusters the
// group consumed (the finer level) go to the next queue. The first output cluster of a group expands it, so every group is expanded once. A group
// is only refined when the page that holds its inputs is resident; otherwise the coarser cluster is drawn and the page is requested through `feedback`.
//
// Two passes per frame (pass 0 and 1): pass 0 tests against the pyramid of the previous frame (reprojected) and defers what it finds hidden;
// after pass 0 is drawn the pyramid is rebuilt from the new depth and pass 1 traverses the deferred nodes against it, drawing what was wrongly hidden.
//
// queues (uint2): section 0 = queue A, 1 = queue B, 2 = deferred nodes; counters (uint): [0] queue A count, [1] queue B count, [2] visible count,
// [3] overflow, [4] visited, [5] frustum culled, [6] blocked by a missing page, [7] triangles drawn, [8] deferred count, [9] clusters drawn by pass 0,
// [10] hidden nodes. feedback (uint, 2 per page): [2p] frame the page was drawn in (frameIndex + 1), [2p+1] float bits of the largest pixel error
// that wanted the page.
import nova.common;
import nova.vgeo;

static const uint kQueueCapacity = 1u << 21;
static const uint kVisibleCapacity = 1u << 21;
static const uint kDeferredCounter = 8u;

struct CullData
{
    float4 planes[6];
    float4x4 prevViewProj;
    float4x4 viewProj;
};

struct Params
{
    DescriptorHandle<StructuredBuffer<VgCluster>> clusters;
    DescriptorHandle<StructuredBuffer<uint>> children;
    DescriptorHandle<StructuredBuffer<uint>> pageTable;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<CullData>> cull;
    DescriptorHandle<RWStructuredBuffer<uint2>> queues;
    DescriptorHandle<RWStructuredBuffer<uint>> counters;
    DescriptorHandle<RWStructuredBuffer<uint2>> visible;
    DescriptorHandle<RWStructuredBuffer<uint>> feedback;
    DescriptorHandle<RWStructuredBuffer<uint>> args;   // [0..2] dispatch arguments of the next traverse, [4..6] / [8..10] mesh shader arguments of the raster passes
    uint instanceCount;
    uint pageCount;
    float errorPixels; // draw a cluster when its error projects to at most this many pixels
    uint queuePair;    // counter index of the queue being read | counter index of the queue being written << 8
    uint pass;         // 0: test against the previous frame's pyramid, 1: test against this frame's
    uint hzb;          // srv index of the pyramid table (levels, width, height, level textures), kInvalid = no occlusion test
};
ConstantBuffer<Params> p : register(b0);

uint srcCounter() { return p.queuePair & 255u; }
uint dstCounter() { return p.queuePair >> 8; }
uint sectionOf(uint counter) { return counter == kDeferredCounter ? 2u : counter; }

bool sphereInFrustum(CullData c, float3 center, float radius)
{
    for (uint i = 0; i < 6; i++)
    {
        float4 pl = c.planes[i];
        if (dot(pl.xyz, center) + pl.w < -radius)
            return false;
    }
    return true;
}

/// True when the sphere lies completely behind what the depth pyramid holds (reverse z: its nearest depth is smaller than the farthest occluder
/// depth of every texel it covers). Anything unsure (camera inside, behind the near plane) counts as visible.
bool sphereOccluded(CullData c, FrameData f, float3 center, float radius)
{
    if (p.hzb == kInvalid)
        return false;
    float3 toCam = f.cameraPosition.xyz - center;
    float d = length(toCam);
    if (d <= radius * 1.05)
        return false;
    float4x4 m = p.pass == 0 ? c.prevViewProj : c.viewProj;
    // Under parallel projection the depth gradient points toward the near plane, even off axis.
    float3 nearest = m[3][3] != 0.0 ? center + normalize(m[2].xyz) * radius : center + toCam * (radius / d);
    float4 cn = mul(m, float4(nearest, 1.0));
    if (cn.w <= 0.0)
        return false;
    float nearDepth = cn.z / cn.w;
    float2 lo = float2(1e9, 1e9), hi = float2(-1e9, -1e9);
    [unroll]
    for (uint i = 0; i < 8; i++)
    {
        float3 corner = center + float3((i & 1) != 0 ? radius : -radius, (i & 2) != 0 ? radius : -radius, (i & 4) != 0 ? radius : -radius);
        float4 cc = mul(m, float4(corner, 1.0));
        if (cc.w <= 0.0)
            return false;
        float2 ndc = cc.xy / cc.w;
        lo = min(lo, ndc);
        hi = max(hi, ndc);
    }
    ByteAddressBuffer table = rawBuffer(p.hzb);
    uint levels = table.Load(0);
    float2 size = float2(table.Load(4), table.Load(8));
    float2 uvLo = clamp(float2(lo.x * 0.5 + 0.5, 0.5 - hi.y * 0.5), 0.0, 1.0);
    float2 uvHi = clamp(float2(hi.x * 0.5 + 0.5, 0.5 - lo.y * 0.5), 0.0, 1.0);
    float2 pixels = (uvHi - uvLo) * size;
    float extent = max(max(pixels.x, pixels.y), 1.0);
    // Level L has texels of 2^(L+1) pixels: pick the one where the rectangle covers at most 2 x 2 texels.
    uint level = min((uint)max(ceil(log2(extent)) - 1.0, 0.0), levels - 1u);
    Texture2D<float> pyramid = DescriptorHandle<Texture2D<float>>(uint2(NonUniformResourceIndex(table.Load(12 + level * 4)), 0));
    uint w, h;
    pyramid.GetDimensions(w, h);
    int2 a = int2(uvLo * float2(w, h));
    int2 b = int2(uvHi * float2(w, h));
    a = clamp(a, int2(0, 0), int2(w - 1, h - 1));
    b = clamp(b, int2(0, 0), int2(w - 1, h - 1));
    float farthest = min(min(pyramid.Load(int3(a.x, a.y, 0)), pyramid.Load(int3(b.x, a.y, 0))), min(pyramid.Load(int3(a.x, b.y, 0)), pyramid.Load(int3(b.x, b.y, 0))));
    return nearDepth * 1.02 < farthest;
}

[shader("compute")]
[numthreads(64, 1, 1)]
void beginFrame(uint3 id : SV_DispatchThreadID)
{
    RWStructuredBuffer<uint> counters = p.counters;
    if (id.x < 16)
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
    if (!sphereInFrustum(p.cull[0], inst.bounds.xyz, inst.bounds.w))
        return;
    RWStructuredBuffer<uint> counters = p.counters;
    // A partial protected cut has no drawable root when it occupies the entire pool.
    if (p.pageTable[p.pageCount + inst.vertexBuffer] == 2u)
    {
        InterlockedAdd(counters[6], 1);
        return;
    }
    uint slot;
    InterlockedAdd(counters[0], 1, slot);
    if (slot >= kQueueCapacity)
    {
        InterlockedOr(counters[3], 1);
        return;
    }
    RWStructuredBuffer<uint2> q = p.queues;
    q[slot] = uint2(id.x, inst.indexBuffer);
}

/// Computes the group count of the next traverse from the size of the queue it reads and empties the queue it writes.
[shader("compute")]
[numthreads(1, 1, 1)]
void prepare(uint3 id : SV_DispatchThreadID)
{
    RWStructuredBuffer<uint> counters = p.counters;
    uint n = min(counters[srcCounter()], kQueueCapacity);
    RWStructuredBuffer<uint> args = p.args;
    args[0] = (n + 63) / 64;
    args[1] = 1;
    args[2] = 1;
    counters[dstCounter()] = 0;
}

[shader("compute")]
[numthreads(64, 1, 1)]
void traverse(uint3 id : SV_DispatchThreadID)
{
    RWStructuredBuffer<uint> counters = p.counters;
    uint src = srcCounter(), dst = dstCounter();
    if (id.x >= min(counters[src], kQueueCapacity))
        return;
    RWStructuredBuffer<uint2> queues = p.queues;
    uint2 item = queues[sectionOf(src) * kQueueCapacity + id.x];
    InstanceData inst = p.instances[item.x];
    VgCluster cl = p.clusters[item.y];
    FrameData f = p.frame[0];
    CullData cd = p.cull[0];
    InterlockedAdd(counters[4], 1);

    float scale = asfloat(inst.pad0);
    float3 groupCenter = mul(inst.world, float4(cl.lodSphere.xyz, 1.0)).xyz;
    float groupRadius = cl.lodSphere.w * scale;
    if (!sphereInFrustum(cd, groupCenter, groupRadius))
    {
        InterlockedAdd(counters[5], 1);
        return;
    }
    if (sphereOccluded(cd, f, groupCenter, groupRadius))
    {
        if (p.pass == 0)
        {
            // Maybe hidden only by an out of date pyramid: look at it again once this frame's depth exists.
            uint d;
            InterlockedAdd(counters[kDeferredCounter], 1, d);
            if (d < kQueueCapacity)
                queues[2 * kQueueCapacity + d] = item;
            else
                InterlockedOr(counters[3], 1);
        }
        else
        {
            InterlockedAdd(counters[10], 1);
        }
        return;
    }

    // Screen space error of the producer group: pixels per world unit at the nearest point of its sphere.
    float pixelsPerUnit = f.proj[1][1] * f.screen.y * 0.5;
    float dist = parallelProjection(f) ? 1.0 : max(length(groupCenter - f.cameraPosition.xyz) - groupRadius, f.cameraPosition.w);
    float errorPx = cl.lodError * scale * pixelsPerUnit / dist;
    uint flags = vgFlags(cl);
    // The table tail publishes complete protected cuts atomically. Relaxed ancestors are
    // traversal metadata only in this mode: their geometry need never occupy a GPU slot.
    uint mode = p.pageTable[p.pageCount + cl.mesh];
    bool skip = (flags & kVgFlagRelaxed) != 0 && (mode == 1u || (mode == 3u && inst.indexCount != 0u));
    bool refine = cl.childCount > 0 && (skip || errorPx > p.errorPixels);
    if (refine && !skip)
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
            InterlockedAdd(counters[dst], cl.childCount, first);
            if (first + cl.childCount > kQueueCapacity)
            {
                InterlockedOr(counters[3], 1);
                return;
            }
            uint outBase = sectionOf(dst) * kQueueCapacity + first;
            for (uint k = 0; k < cl.childCount; k++)
                queues[outBase + k] = uint2(item.x, p.children[cl.childStart + k]);
        }
        return;
    }
    // Drawn: tighter test with the cluster's own sphere.
    float3 center = mul(inst.world, float4(cl.bounds.xyz, 1.0)).xyz;
    if (!sphereInFrustum(cd, center, cl.bounds.w * scale))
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
    if (v >= kVisibleCapacity)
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

/// Ends a pass: the mesh shader grid of the clusters it added (pass 0: [0, n), pass 1: [n0, n)).
[shader("compute")]
[numthreads(1, 1, 1)]
void finish(uint3 id : SV_DispatchThreadID)
{
    RWStructuredBuffer<uint> counters = p.counters;
    uint n = min(counters[2], kVisibleCapacity);
    uint first = p.pass == 0 ? 0u : counters[9];
    if (p.pass == 0)
        counters[9] = n;
    uint count = n - min(first, n);
    RWStructuredBuffer<uint> args = p.args;
    uint o = p.pass == 0 ? 4u : 8u;
    // Mesh shader grids are limited to 65535 groups per dimension: the raster pass flattens (x, y) again.
    args[o] = max(1u, min(count, 65535u));
    args[o + 1] = max(1u, (count + 65534u) / 65535u);
    args[o + 2] = 1;
    if (count == 0)
        args[o] = 0;
}
