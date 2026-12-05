// Reference path tracer (PLAN 4.9, P7): unidirectional path tracing with next event estimation for the sun and the local lights,
// GGX VNDF + cosine mixture sampling of the same BSDF the raster resolve evaluates (nova/pbr), the environment map and the uniform
// ambient as sky light. Rays are DXR 1.1 inline ray queries against the TLAS the renderer builds from the scene instances.
// One dispatch adds `sampleCount` samples per pixel to a running sum; the average (times the exposure) goes to `output`.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;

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

// ---- the path ---------------------------------------------------------------------------------------------------------
float3 tracePath(RtScene sc, float3 origin, float3 dir, inout Rng rng, FrameData f)
{
    float3 radiance = float3(0, 0, 0);
    float3 throughput = float3(1, 1, 1);
    Texture2D<float4> dfgTable = p.dfg;
    SamplerState dfgSampler = p.linearClamp;
    for (uint bounce = 0; bounce <= p.maxBounces; bounce++)
    {
        HitInfo hit;
        if (!traceClosest(sc, origin, dir, 1e30, rng, hit))
        {
            radiance += throughput * (bounce == 0 ? backgroundColor(sc, f, dir) : skyLight(sc, f, dir));
            break;
        }
        SurfaceHit h = shadeAt(sc, hit, dir);
        radiance += throughput * h.s.emission;
        if (h.unlit)
            break;

        float3 v = -dir;
        BsdfInputs b = makeBsdf(h.s, v, dfgTable, dfgSampler);
        // Direct light first (shadow rays), then the indirect bounce.
        radiance += throughput * directLight(sc, b, h, f, rng) * h.s.occlusion;

        // Lobe selection: specular with probability proportional to its albedo.
        float3 specAlbedo = b.f0 * b.dfg.x + b.dfg.y + b.fmsEms;
        float wSpec = luminance(specAlbedo);
        float wDiff = luminance(b.diffuse);
        float pSpec = wDiff < 1e-4 ? 1.0 : clamp(wSpec / (wSpec + wDiff), 0.05, 0.95);
        float3 tn, tb;
        orthonormalBasis(h.s.normal, tn, tb);
        float3 l;
        float u0 = nextFloat(rng);
        float2 u = float2(nextFloat(rng), nextFloat(rng));
        if (u0 < pSpec)
        {
            float3 ve = float3(dot(v, tn), dot(v, tb), dot(v, h.s.normal));
            float3 hl = sampleGgxVndf(ve, b.alpha, u);
            float3 hw = tn * hl.x + tb * hl.y + h.s.normal * hl.z;
            l = reflect(-v, hw);
        }
        else
        {
            float3 c = cosineHemisphere(u);
            l = tn * c.x + tb * c.y + h.s.normal * c.z;
        }
        float nol = dot(h.s.normal, l);
        if (nol <= 1e-4 || dot(h.s.geometricNormal, l) <= 0.0)
            break;
        float3 hv = normalize(v + l);
        float noh = saturate(dot(h.s.normal, hv));
        float voh = saturate(dot(v, hv));
        float dTerm = D_GGX(noh, b.alpha);
        float pdfSpec = smithG1(b.nov, b.alpha) * dTerm / (4.0 * b.nov);
        float pdfDiff = nol / kPi;
        float pdf = pSpec * pdfSpec + (1.0 - pSpec) * pdfDiff;
        float3 fSpec = dTerm * V_SmithGGXCorrelated(b.nov, nol, b.alpha) * F_Schlick(b.f0, voh) * b.energy;
        float3 f = b.diffuse / kPi + fSpec;
        throughput *= f * nol / max(pdf, 1e-6);
        if (!all(isfinite(throughput)))
            break;
        origin = offsetOrigin(h.position, h.s.geometricNormal);
        dir = l;

        // Russian roulette after a few bounces.
        if (bounce >= 3)
        {
            float q = clamp(max(throughput.x, max(throughput.y, throughput.z)), 0.05, 0.95);
            if (nextFloat(rng) > q)
                break;
            throughput /= q;
        }
    }
    return radiance;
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
