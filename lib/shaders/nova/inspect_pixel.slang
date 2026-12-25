// Resolve the same visible cluster entry as the material pass, before another frame can reuse it.
import nova.common;
import nova.vgeo;

struct Params
{
    DescriptorHandle<Texture2D<uint2>> visibility;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<RWByteAddressBuffer> result;
    uint2 pixel;
    uint tableIndex;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1, 1, 1)]
void main(uint3 tid : SV_DispatchThreadID)
{
    uint2 vis = p.visibility.Load(int3(p.pixel, 0));
    uint index = 0, key = 0, cluster = 0;
    if ((vis.x & 0x80000000u) != 0)
    {
        InstanceData inst;
        uint2 entry = vgVisibleInstance(rawBuffer(p.tableIndex), vis.x, inst);
        index = entry.x;
        cluster = entry.y;
        key = inst.instanceKey;
    }
    else if (vis.x != 0)
    {
        index = vis.x - 1;
        key = p.instances[index].instanceKey;
    }
    p.result.Store4(0, uint4(vis, index, key));
    p.result.Store(16, cluster);
}
