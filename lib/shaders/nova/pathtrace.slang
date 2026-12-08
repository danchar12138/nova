// Reference path tracer (PLAN 4.9, P7): unidirectional path tracing with next event estimation for the sun and the local lights,
// GGX VNDF + cosine mixture sampling of the same BSDF the raster resolve evaluates (nova/pbr), the environment map and the uniform
// ambient as sky light. Rays are DXR 1.1 inline ray queries against the TLAS the renderer builds from the scene instances.
// One dispatch adds `sampleCount` samples per pixel to a running sum; the average (times the exposure) goes to `output`.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.ptcore;
import nova.rcache;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<RWTexture2D<float4>> accum;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
    uint2 size;
    uint firstSample;
    uint sampleCount;
    uint maxBounces;
    float maxRadiance;     // clamp of one sample's luminance after exposure (fireflies); 0 = off
    uint sampleOffset;     // added to the sample index of the random numbers only (another offset = an independent estimate)
};
ConstantBuffer<Params> p : register(b0);

// ---- the path: nova/ptcore, shared with the real-time path tracer ------------------------------------------------------
float3 tracePath(RtScene sc, float3 origin, float3 dir, inout Rng rng, FrameData f)
{
    Texture2D<float4> dfgTable = p.dfg;
    SamplerState dfgSampler = p.linearClamp;
    float firstHit;
    return ptPath(sc, origin, dir, rng, f, p.maxBounces, true, dfgTable, dfgSampler, NoCache(), firstHit);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    FrameData f = p.frame[0];
    RtScene sc;
    sc.instances = p.instances;
    sc.materials = p.materials;
    sc.lights = p.lights;
    sc.env = p.env;
    sc.tlas = p.tlas;
    sc.linearClamp = p.linearClamp;
    float exposure = f.environment.w;
    float3 sum = float3(0, 0, 0);
    for (uint s = 0; s < p.sampleCount; s++)
    {
        Rng rng = makeRng(id.xy, p.sampleOffset + p.firstSample + s);
        float2 jitter = float2(nextFloat(rng), nextFloat(rng));
        float2 pixelNdc = (float2(id.xy) + jitter) * f.screen.zw * float2(2, -2) + float2(-1, 1);
        float4 far = mul(f.invViewProj, float4(pixelNdc, 0.001, 1.0));
        float3 dir = normalize(far.xyz / far.w - f.cameraPosition.xyz);
        float3 radiance = tracePath(sc, f.cameraPosition.xyz, dir, rng, f);
        if (!all(isfinite(radiance)))
            radiance = float3(0, 0, 0);
        if (p.maxRadiance > 0.0)
        {
            float lum = luminance(radiance) * exposure;
            if (lum > p.maxRadiance)
                radiance *= p.maxRadiance / lum;
        }
        sum += radiance;
    }
    RWTexture2D<float4> accum = p.accum;
    float3 total = sum + (p.firstSample > 0 ? accum[id.xy].rgb : float3(0, 0, 0));
    accum[id.xy] = float4(total, 1.0);
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(total / float(p.firstSample + p.sampleCount) * exposure, 1.0);
}
