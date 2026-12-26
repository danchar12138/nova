// GPU culling: one thread per instance tests the instance's bounding sphere against the six planes of a view (the camera or one
// shadow cascade) and appends a DrawIndirect record for every survivor. The visibility and shadow passes then draw with a single
// indirect call per view whose vertex shader reads the instance index from `visible` (per-instance input).
//
// Per view v (capacity C = max instance count):  args[v*C + k] = {vertexCount, instanceCount, startVertex, startInstance = k}
//                                               visible[v*C + k] = instance index        counters[v] = number of survivors
import nova.common;

struct Params
{
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<float4>> planes;      // 6 per view: xyz = inward normal, w = distance
    DescriptorHandle<RWStructuredBuffer<uint4>> args;
    DescriptorHandle<RWStructuredBuffer<uint>> visible;
    DescriptorHandle<RWStructuredBuffer<uint>> counters;
    uint instanceCount;
    uint capacity;
    uint view;           // which view this dispatch culls
    uint viewCount;      // reset only: how many views exist
    uint flagMask;       // instance.flags bit that must be set (kInstanceMain / kInstanceCaster)
    uint frustumTest;    // 0: skip the plane test
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void reset(uint3 id : SV_DispatchThreadID)
{
#ifdef NOVA_RESET_SHADOW_VIEWS
    // View zero still holds the camera draw list. Only reset cascade views.
    if (id.x < p.capacity * (p.viewCount - 1u))
        p.args[p.capacity + id.x] = uint4(0, 0, 0, 0);
    if (id.x + 1u < p.viewCount)
        p.counters[id.x + 1u] = 0;
#else
    uint total = p.capacity * p.viewCount;
    if (id.x < total)
        p.args[id.x] = uint4(0, 0, 0, 0);
    if (id.x < p.viewCount)
        p.counters[id.x] = 0;
#endif
}

[shader("compute")]
[numthreads(64, 1, 1)]
void cull(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.instanceCount)
        return;
    InstanceData inst = p.instances[id.x];
    if ((inst.flags & p.flagMask) == 0)
        return;
    if (p.frustumTest != 0)
    {
        float3 c = inst.bounds.xyz;
        float r = inst.bounds.w;
        for (uint i = 0; i < 6; i++)
        {
            float4 pl = p.planes[p.view * 6 + i];
            if (dot(pl.xyz, c) + pl.w < -r)
                return;
        }
    }
    uint slot;
    InterlockedAdd(p.counters[p.view], 1, slot);
    uint k = p.view * p.capacity + slot;
    p.args[k] = uint4(inst.indexCount, 1, 0, slot);
    p.visible[k] = id.x;
}
