// Radiance cache update (nova/rcache, ADR 0026): one short path per block of pixels, started at the first surface the camera sees. Every vertex gets a
// voxel; walking back from the end of the path, the radiance that left the next vertex towards the previous one is the sample for the previous vertex's
// voxel: sample(i) = emission(i+1) + direct(i+1) + albedo(i+1) * sample(i+1). The last vertex asks the cache itself (so the cache feeds on its own
// previous frame and the bounce count grows without bound over time), or the sky when the path escapes.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.ptcore;
import nova.rcache;
import nova.specchain;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
    DescriptorHandle<RWStructuredBuffer<uint>> rcKeys;
    DescriptorHandle<RWStructuredBuffer<uint>> rcAccum;
    DescriptorHandle<RWStructuredBuffer<float4>> rcData;
    uint2 size;            // render size in pixels
    uint rcCapacity;
    float rcCell;
    float rcLod;
    uint stride;           // one path per stride x stride pixels
    uint maxVertices;      // path vertices including the first surface (2..6)
    uint frameCounter;
    uint pad;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    uint2 base = id.xy * p.stride;
    if (base.x >= p.size.x || base.y >= p.size.y)
        return;
    FrameData f = p.frame[0];
    RtScene sc;
    sc.instances = p.instances;
    sc.materials = p.materials;
    sc.lights = p.lights;
    sc.env = p.env;
    sc.tlas = p.tlas;
    sc.linearClamp = p.linearClamp;
    RcView rc;
    rc.keys = p.rcKeys;
    rc.accum = p.rcAccum;
    rc.data = p.rcData;
    rc.capacity = p.rcCapacity;
    rc.cellSize = p.rcCell;
    rc.lodDistance = p.rcLod;
    rc.pad = 0;
    Texture2D<float4> dfgTable = p.dfg;
    SamplerState dfgSampler = p.linearClamp;

    Rng rng = makeRng(id.xy, p.frameCounter * 5u + 17u);
    float2 jitter = float2(nextFloat(rng), nextFloat(rng)) * float(p.stride);
    float2 pixel = min(float2(base) + jitter, float2(p.size) - 0.01);
    float2 pixelNdc = pixel * f.screen.zw * float2(2, -2) + float2(-1, 1);
    float4 far = mul(f.invViewProj, float4(pixelNdc, 0.001, 1.0));
    float3 dir = normalize(far.xyz / far.w - f.cameraPosition.xyz);
    float3 origin = f.cameraPosition.xyz;

    uint slots[6];
    float3 direct[6];
    float3 albedo[6];
    uint n = 0;
    float3 tail = float3(0, 0, 0);       // radiance arriving at the last vertex from beyond it
    bool tailFromCache = false;
    uint maxVertices = clamp(p.maxVertices, 2u, 6u);
    for (uint b = 0; b < maxVertices; b++)
    {
        HitInfo hit;
        if (!traceClosest(sc, origin, dir, 1e30, rng, hit))
        {
            if (b == 0)
                return;
            tail = skyLight(sc, f, dir);
            break;
        }
        SurfaceHit h = shadeAt(sc, hit, dir);
        if (h.unlit)
        {
            if (b == 0)
                return;
            tail = h.s.emission;
            break;
        }
        float3 gn = dot(h.s.geometricNormal, dir) < 0.0 ? h.s.geometricNormal : -h.s.geometricNormal;
        uint index, key;
        rc.voxel(f, h.position, gn, index, key);
        bool metal = false;   // a metal or mirror vertex is not a cache voxel: the path goes through it by its specular lobe (ADR 0030)
        albedo[n] = float3(0, 0, 0);
        direct[n] = float3(0, 0, 0);
        if (b > 0 || b == maxVertices - 1)
        {
            float3 v = -dir;
            BsdfInputs bs = makeBsdf(h.s, v, dfgTable, dfgSampler);
            BsdfInputs bd = bs;
            ptSurfaceLighting(bd);
            albedo[n] = bs.diffuseFull * (1.0 - saturate(h.s.subsurface));
            if (b > 0)
            {
                direct[n] = h.s.emission + directLight(sc, bd, h, f, rng) * h.s.occlusion;
                if (b < maxVertices - 1 && bsdfIsMetalLike(bs))
                {
                    metal = true;
                    albedo[n] = bs.specAlbedo + bs.fmsEms;
                }
            }
        }
        slots[n] = metal ? kRcNone : rc.insert(index, key);
        n++;
        if (b == maxVertices - 1)
        {
            float3 l;
            tailFromCache = true;
            tail = rc.lookup(f, h.position, gn, l) ? l : float3(0, 0, 0);
            break;
        }
        if (metal)
        {
            float3 next, nextOrigin;
            if (!sampleSpecularDirection(h, dir, rng, next, nextOrigin))
                break;
            dir = next;
            origin = nextOrigin;
            continue;
        }
        float3 tn, tb;
        orthonormalBasis(h.s.normal, tn, tb);
        float3 c = cosineHemisphere(float2(nextFloat(rng), nextFloat(rng)));
        dir = tn * c.x + tb * c.y + h.s.normal * c.z;
        if (dot(dir, h.s.geometricNormal) <= 0.0)
            break;
        origin = offsetOrigin(h.position, h.s.geometricNormal);
    }
    if (n == 0)
        return;
    float3 incoming = tail;
    for (int i = (int)n - 1; i >= 0; i--)
    {
        float3 s = ptClampFireflies(incoming, f);
        if (slots[i] != kRcNone && !(tailFromCache && i == (int)n - 1) && all(isfinite(s)))
            rc.add(slots[i], s);
        incoming = direct[i] + albedo[i] * incoming;
    }
}
