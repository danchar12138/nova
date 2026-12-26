// Forward splat of transmitted sunlight through the two FFT water cascades. Each source sample contributes flux to the depth planes its ray crosses.
// Summing their footprints preserves folds in the ray map, where several parts of the water illuminate the same receiver.
import nova.common;
#ifdef NOVA_OCEAN_SHADOWS
import nova.envlight;
import nova.rtscene;
#endif

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<Texture2D<float4>> disp0;
    DescriptorHandle<Texture2D<float4>> disp1;
    DescriptorHandle<Texture2D<float4>> slope0;
    DescriptorHandle<Texture2D<float4>> slope1;
    DescriptorHandle<SamplerState> samp;
    DescriptorHandle<RWStructuredBuffer<uint>> flux;
    DescriptorHandle<RWTexture3D<float>> output;
    float patch0;
    float patch1;
    float waveScale;
    float cell;
#ifdef NOVA_OCEAN_SHADOWS
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    float seaLevel;
#endif
};
ConstantBuffer<Params> p : register(b0);

static const uint kSize = 256u;
static const uint kSlices = 8u;
static const float kFluxScale = 32768.0;
static const float kEta = 1.0 / 1.33;

uint voxelIndex(uint2 xy, uint slice)
{
    return xy.x + kSize * (xy.y + kSize * slice);
}

float transmission(float cosIncident, float cosTransmitted)
{
    float rs = (kEta * cosIncident - cosTransmitted) / (kEta * cosIncident + cosTransmitted);
    float rp = (cosIncident - kEta * cosTransmitted) / (cosIncident + kEta * cosTransmitted);
    return 1.0 - 0.5 * (rs * rs + rp * rp);
}

[shader("compute")]
[numthreads(256, 1, 1)]
void clearFlux(uint3 id : SV_DispatchThreadID)
{
    if (id.x < kSize * kSize * kSlices)
        p.flux[id.x] = 0u;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void splat(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= kSize * 2u))
        return;
    FrameData f = p.frame[0];
    float3 sun = f.sunDirection.xyz;
    if (sun.y < 1e-3 || !any(f.sunRadiance.rgb > 0.0))
        return;
    float2 source = (float2(id.xy) + 0.5) * 0.5;
    float2 center = floor(f.cameraPosition.xz / p.cell) * p.cell;
    float2 xz = center + (source - float(kSize) * 0.5) * p.cell;
    float2 uv0 = xz / p.patch0;
    float2 uv1 = xz / p.patch1;
    float3 disp = p.disp0.SampleLevel(p.samp, uv0, 0).xyz + p.disp1.SampleLevel(p.samp, uv1, 0).xyz;
    float2 slope = (p.slope0.SampleLevel(p.samp, uv0, 0).xy + p.slope1.SampleLevel(p.samp, uv1, 0).xy) * p.waveScale;
    float3 n = normalize(float3(-slope.x, 1.0, -slope.y));
    float incidence = dot(n, sun);
    if (incidence <= 0.0)
        return;
#ifdef NOVA_OCEAN_SHADOWS
    RtScene sc;
    sc.tlas = p.tlas;
    sc.instances = p.instances;
    sc.materials = p.materials;
    sc.lights = DescriptorHandle<StructuredBuffer<LightData>>(uint2(0, 0));
    sc.env = DescriptorHandle<StructuredBuffer<EnvData>>(uint2(0, 0));
    sc.linearClamp = p.samp;
    float3 entry = float3(xz.x + disp.x, p.seaLevel + disp.y * p.waveScale, xz.y + disp.z);
    Rng rng = makeRng(id.xy, f.frameIndex);
    if (occludedMask(sc, offsetOrigin(entry, n), sun, 1e6, 2u, rng))
        return;
#endif
    float3 d = refract(-sun, n, kEta);
    if (d.y > -1e-3)
        return;
#ifdef NOVA_OCEAN_SHADOWS
    RayDesc waterRay;
    waterRay.Origin = entry + d * 0.002;
    waterRay.Direction = d;
    waterRay.TMin = 0.0;
    waterRay.TMax = max(64.0 + disp.y * p.waveScale, 0.0) / -d.y;
    RayQuery<RAY_FLAG_NONE> waterQuery;
    waterQuery.TraceRayInline(sc.tlas, RAY_FLAG_CULL_BACK_FACING_TRIANGLES, 2u, waterRay);
    while (waterQuery.Proceed())
    {
        if (waterQuery.CandidateType() == CANDIDATE_NON_OPAQUE_TRIANGLE &&
            acceptCandidate(sc, waterQuery.CandidateInstanceID(), waterQuery.CandidatePrimitiveIndex(), waterQuery.CandidateTriangleBarycentrics(), rng))
            waterQuery.CommitNonOpaqueTriangleHit();
    }
    float blockerDistance = waterQuery.CommittedStatus() == COMMITTED_TRIANGLE_HIT ? waterQuery.CommittedRayT() : 1e30;
#endif
    float3 flat = refract(-sun, float3(0, 1, 0), kEta);
    // Flux per horizontal cell as a fraction of the irradiance of a flat interface. Four rays stratify each cell.
    float weight = incidence * transmission(incidence, -dot(n, d)) / max(n.y * sun.y * transmission(sun.y, -flat.y), 1e-5);
    float2 shift = d.xz / -d.y;
    float2 flatShift = flat.xz / -flat.y;
    RWStructuredBuffer<uint> flux = p.flux;
    for (uint slice = 0u; slice < kSlices; ++slice)
    {
        float depth = slice == 0u ? 0.0 : exp2(float(slice) - 1.0);
        float travel = depth + disp.y * p.waveScale;
#ifdef NOVA_OCEAN_SHADOWS
        // Carry the incoming flux through the first plane beyond an intersection. Otherwise interpolation
        // with the occluded plane dims the receiver itself, whose depth can fall between planes.
        float lowerDepth = slice < 2u ? 0.0 : 0.5 * depth;
        if (blockerDistance + 0.02 < max(lowerDepth + disp.y * p.waveScale, 0.0) / -d.y)
            continue;
#endif
        // Store coordinates in the moving frame of the flat refracted ray. This keeps the full patch useful at oblique sun angles.
        float2 dst = source - 0.5 + (disp.xz + shift * max(travel, 0.0) - flatShift * depth) / p.cell;
        int2 base = int2(floor(dst));
        float2 w = frac(dst);
        float units = min(weight, 64.0) * (0.25 * kFluxScale);
        [unroll]
        for (uint tap = 0u; tap < 4u; ++tap)
        {
            int2 offset = int2(tap & 1u, tap >> 1u);
            int2 pixel = base + offset;
            if (all(pixel >= 0) && all(pixel < int(kSize)))
            {
                float2 blend = lerp(1.0 - w, w, float2(offset));
                InterlockedAdd(flux[voxelIndex(uint2(pixel), slice)], uint(units * blend.x * blend.y + 0.5));
            }
        }
    }
}

[shader("compute")]
[numthreads(8, 8, 1)]
void resolve(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= kSize) || id.z >= kSlices)
        return;
    p.output[id] = float(p.flux[voxelIndex(id.xy, id.z)]) / kFluxScale;
}
