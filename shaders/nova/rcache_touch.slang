// Does nothing: dispatching it with the radiance cache buffers as UAV parameters makes the GPU layer put a UAV barrier between the passes that write the
// cache (rcache_update, rcache_resolve) and the resolve pass that reads it through the table of nova/rcache.
struct Params
{
    DescriptorHandle<RWStructuredBuffer<uint>> keys;
    DescriptorHandle<RWStructuredBuffer<float4>> data;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
}
