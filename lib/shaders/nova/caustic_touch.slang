// Does nothing: dispatching it with the caustic map buffers as UAV parameters makes the GPU layer put a UAV barrier between the passes that write the
// map (caustic_photons, caustic_resolve) and the passes that read it through the table of nova/caustic (the resolve pass, the radiance cache update).
struct Params
{
    DescriptorHandle<RWStructuredBuffer<uint>> keys;
    DescriptorHandle<RWStructuredBuffer<uint4>> data;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
}
