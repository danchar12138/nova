// DDGI probe update, step 1: every probe shoots `raysPerProbe` rays into the scene (DXR inline ray queries against the TLAS) and
// writes the radiance leaving the hit (direct light with shadow rays, plus the previous frame's probes for further bounces) or the sky
// color, and the hit distance. Step 2 (ddgi_blend.slang) folds the rays into the probe atlases.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.rtshade;
import nova.ddgidata;

struct Params
{
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<DdgiData>> ddgi;
    DescriptorHandle<RWStructuredBuffer<float4>> rays;   // probe * raysPerProbe + ray: radiance, signed hit distance
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<Texture2D<float4>> irradiance;   // read through the heap index in DdgiData; bound so the GPU layer transitions it
    DescriptorHandle<Texture2D<float4>> visibility;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(32, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    DdgiData d = p.ddgi[0];
    uint ray = id.x;
    uint probe = id.y;
    if (ray >= d.head2.y)
        return;
    uint cascade = probe / d.counts.w;
    if (cascade >= d.head.y)
        return;
    FrameData f = p.frame[0];
    RtScene sc;
    sc.instances = p.instances;
    sc.materials = p.materials;
    sc.lights = p.lights;
    sc.env = p.env;
    sc.tlas = p.tlas;
    sc.linearClamp = p.linearClamp;

    int3 slot = ddgiSlotOf(d, probe % d.counts.w);
    float3 origin = ddgiProbePosition(d, cascade, ddgiCellOf(d, cascade, slot, d.base[cascade].xyz));
    float3 dir = ddgiRayDirection(d, ray);
    float maxDist = d.spacing[cascade] * d.tuning.w;
    Rng rng = makeRng(uint2(ray, probe), f.frameIndex);

    float3 radiance = float3(0, 0, 0);
    float dist = maxDist;
    HitInfo hit;
    if (!traceClosest(sc, origin, dir, 1e30, rng, hit))
    {
        radiance = skyLight(sc, f, dir);
        dist = -maxDist;   // a negative distance marks a ray that reached the sky
    }
    else
    {
        SurfaceHit h = shadeAt(sc, hit, dir);
        dist = min(hit.t, maxDist);
        if (h.backface)
        {
            dist = min(hit.t, maxDist) * 0.2;   // the probe sits inside a surface: treat the direction as nearly blocked
        }
        else
        {
            Texture2D<float4> dfgTable = p.dfg;
            SamplerState dfgSampler = p.linearClamp;
            radiance = hitRadiance(sc, h, dir, f, d, rng, dfgTable, dfgSampler);
        }
    }
    if (!all(isfinite(radiance)))
        radiance = float3(0, 0, 0);
    RWStructuredBuffer<float4> rays = p.rays;
    rays[probe * d.head2.y + ray] = float4(radiance, dist);
}
