// Command lifetime probe; the old and replacement pipelines deliberately produce different values.
#ifndef LEVEL
#define LEVEL 1
#endif
#ifdef PROBE_COMPUTE
struct Params { DescriptorHandle<RWByteAddressBuffer> output; uint slot; };
ConstantBuffer<Params> p : register(b0);
[shader("compute")]
[numthreads(1, 1, 1)]
void computeMain() { p.output.Store(p.slot * 4, LEVEL); }
#else
[shader("vertex")]
float4 vsMain(uint id : SV_VertexID) : SV_Position
{
    return float4(id == 2 ? 3 : -1, id == 1 ? 3 : -1, 0, 1);
}
[shader("pixel")]
float4 psMain() : SV_Target { return float4(LEVEL == 1, LEVEL == 2, 0, 1); }
#endif
