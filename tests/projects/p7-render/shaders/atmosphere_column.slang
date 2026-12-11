import nova.refatmosphere;
import nova.atmosphere;

struct Probe
{
    float4 originLimit; // xyz world metres, w endpoint distance in metres
    float4 direction;
};

struct Params
{
    DescriptorHandle<StructuredBuffer<AtmosphereData>> atmosphere;
    DescriptorHandle<StructuredBuffer<Probe>> probes;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint count;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count) return;
    AtmosphereData atmo = p.atmosphere[0];
    Probe probe = p.probes[id.x];
    ReferenceAtmosphereRay ray = referenceAtmosphereRay(atmo, probe.originLimit.xyz, probe.direction.xyz);
    ReferenceAtmosphereSegment segment = referenceAtmosphereSegment(atmo, ray, probe.originLimit.w);
    float3 depth = referenceAtmosphereDepth(atmo, ray, segment);
    p.output[id.xy] = float4(depth, segment.ground ? -(1.0 + segment.end) : segment.end - segment.start);
}
