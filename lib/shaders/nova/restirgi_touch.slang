// Does nothing: dispatching it with the ReSTIR GI buffers as read-write parameters makes the GPU layer put them in the unordered access state (and a
// barrier after the previous pass), which the resolve pass needs because it reaches them through the table of nova/hybrid.
struct Params
{
    DescriptorHandle<RWStructuredBuffer<uint4>> res;
    DescriptorHandle<RWStructuredBuffer<uint4>> geo;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
}
