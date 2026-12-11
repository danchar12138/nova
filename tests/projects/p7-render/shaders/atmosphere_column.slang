import nova.refatmosphere;
import nova.atmosphere;
import nova.sampling;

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

[shader("compute")]
[numthreads(8, 1, 1)]
void flight(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count) return;
    AtmosphereData atmo = p.atmosphere[0];
    Probe probe = p.probes[0];
    float limit = probe.originLimit.w;
    ReferenceAtmosphereRay ray = referenceAtmosphereRay(atmo, probe.originLimit.xyz, probe.direction.xyz);
    ReferenceAtmosphereSegment segment = referenceAtmosphereSegment(atmo, ray, limit);
    float3 escaped = 0.0, rayleigh = 0.0, mie = 0.0;
    float invalid = 0.0;
    const uint samples = 1024;
    for (uint s = 0; s < samples; s++)
    {
        Rng rng = makeRng(id.xy, s);
        ReferenceAtmosphereFlight event = referenceAtmosphereFlight(atmo, ray, segment, limit, rng);
        bool bounded = event.scattered ? event.distance >= 0.0 && event.distance < limit : event.distance == limit;
        if (!bounded || !all(isfinite(event.survival + event.rayleigh + event.mie))) invalid += 1.0;
        escaped += event.survival;
        rayleigh += event.rayleigh;
        mie += event.mie;
    }
    p.output[uint2(id.x, 0)] = float4(escaped / float(samples), invalid);
    p.output[uint2(id.x, 1)] = float4(rayleigh / float(samples), 0.0);
    p.output[uint2(id.x, 2)] = float4(mie / float(samples), 0.0);
}
