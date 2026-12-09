// Virtual texture feedback collection (Q9, ADR 0032): one thread per page table word; the words nova/vt_feedback marked are cleared and their
// indices appended to a list. Word 0 of the list buffer is the count (it keeps counting past the capacity), the indices follow.
import nova.common;

struct Params
{
    DescriptorHandle<RWStructuredBuffer<uint>> feedback;
    DescriptorHandle<RWStructuredBuffer<uint>> list;
    uint count;      // page table words in use
    uint capacity;   // indices the list can take
    uint2 pad;
};
ConstantBuffer<Params> p : register(b0);

[numthreads(256, 1, 1)]
void main(uint3 tid : SV_DispatchThreadID)
{
    uint i = tid.x;
    if (i >= p.count)
        return;
    if (p.feedback[i] == 0u)
        return;
    p.feedback[i] = 0u;
    uint at;
    InterlockedAdd(p.list[0], 1u, at);
    if (at < p.capacity)
        p.list[1u + at] = i;
}
