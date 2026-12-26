import nova.common;
import nova.ssr;
struct Params
{
    DescriptorHandle<ByteAddressBuffer> table;
    DescriptorHandle<RWByteAddressBuffer> output;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1,1,1)]
void main(uint3 id : SV_DispatchThreadID)
{
    FrameData f = (FrameData)0;
    f.viewProj = float4x4(1,0,0,0, 0,1,0,0, 0,0,0,0.1, 0,0,-1,0);
    float2 size = float2(32,32);
    SsrHit hit = traceSsrHit(p.table, f, float3(-0.5,0,-1), float3(1,0,0), normalize(float3(0.5,0,-1)), size);
    p.output.Store4(0, asuint(float4(hit.pixel, hit.depth, hit.weight)));
    SsrHit vertical = traceSsrHit(p.table, f, float3(0,-0.5,-1), float3(0,1,0), normalize(float3(0,0.5,-1)), size);
    p.output.Store2(48, asuint(vertical.pixel));
    // An independent pass chooses the projection and depth of the queried surface.
    p.output.Store4(16, asuint(sampleSsr(p.table, size, hit, float4(0,0,0.1,2), float2(0,0)).color));
    p.output.Store4(32, asuint(sampleSsr(p.table, size, hit, float4(0,0,0.1,3), float2(0,0)).color));
}
