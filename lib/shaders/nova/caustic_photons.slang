// Photon pass of the caustic map (nova/caustic, Q11, ADR 0033): one thread per photon. A photon starts at a light (a point of the sun's emission plane, or
// the light's position) towards one of the casters (mirrors, polished metals, glass and water: `CausticEmitter`), follows the chain of specular events
// (reflection off a smooth metal, reflection or refraction at a dielectric interface with the Fresnel probability, absorption inside the glass) and deposits
// its flux where it first lands on a surface that scatters diffusely. A photon whose first hit is not a caster is the direct light the shadow rays already
// account for and is dropped; so is one that leaves the scene.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.lightfn;
import nova.rtscene;
import nova.ptcore;
import nova.specchain;
import nova.caustic;
#ifdef NOVA_REFERENCE_FOG
import nova.refmedium;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
import nova.atmosphere;
import nova.refatmosphere;
#endif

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
    DescriptorHandle<StructuredBuffer<CausticEmitter>> emitters;
    DescriptorHandle<RWStructuredBuffer<uint>> cKeys;
    DescriptorHandle<RWStructuredBuffer<uint>> cAccum;
    uint capacity;
    float cell;
    float lod;
    uint emitterCount;
    uint photons;
    uint frameCounter;
    uint maxSteps;
    uint pad;
#ifdef NOVA_REFERENCE_FOG
    DescriptorHandle<StructuredBuffer<float4>> fogData;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
    DescriptorHandle<StructuredBuffer<AtmosphereData>> atmosphereData;
#endif
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    uint photon = id.x + (id.y << 16u); // dispatchSize in caustics.ts
    if (photon >= p.photons || p.emitterCount == 0u)
        return;
    FrameData f = p.frame[0];
    RtScene sc;
    sc.instances = p.instances;
    sc.materials = p.materials;
    sc.lights = p.lights;
    sc.env = p.env;
    sc.tlas = p.tlas;
    sc.linearClamp = p.linearClamp;
    Texture2D<float4> dfgTable = p.dfg;
    SamplerState dfgSampler = p.linearClamp;
    CausticView view;
    view.keys = p.cKeys;
    view.accum = p.cAccum;
    view.data = DescriptorHandle<RWStructuredBuffer<uint4>>(uint2(0, 0));
    view.mask = DescriptorHandle<RWStructuredBuffer<uint>>(uint2(0, 0));
    view.maskSize = 2;
    view.capacity = p.capacity;
    view.cellSize = p.cell;
    view.lodDistance = p.lod;

    Rng rng = makeRng(uint2(photon & 1023u, photon >> 10u), p.frameCounter * 7u + 3u);
    // The emitter: binary search in the cumulative selection probabilities.
    float pick = nextFloat(rng);
    uint lo = 0u, hi = p.emitterCount - 1u;
    while (lo < hi)
    {
        uint mid = (lo + hi) >> 1u;
        if (p.emitters[mid].axisU.w >= pick)
            hi = mid;
        else
            lo = mid + 1u;
    }
    CausticEmitter e = p.emitters[lo];
    uint groupStart = (uint)e.group.x, groupCount = (uint)e.group.y;
    bool isLocal = e.origin.w > 0.5;
#ifdef NOVA_REFERENCE_ATMOSPHERE
    AtmosphereData air = p.atmosphereData[0];
    sc.air = air;
    bool atmosphericSun = !isLocal && e.info.z > 0.5;
#endif
    float3 origin, dir;
    float density = 0.0;
    float3 flux;
    LightData light = p.lights[0];
    if (!isLocal)
    {
        float2 ab = float2(nextFloat(rng), nextFloat(rng)) * 2.0 - 1.0;
        origin = e.origin.xyz + e.axisU.xyz * ab.x + e.axisV.xyz * ab.y;
#ifdef NOVA_REFERENCE_ATMOSPHERE
        if (atmosphericSun)
        {
            dir = -refAtmoSolarDirection(air, rng);
            // A plane perpendicular to the disc axis intercepts only the projected flux.
            flux = refAtmoSolarNee(air) * max(0.0, dot(-dir, air.sun.xyz));
        }
        else
#endif
        {
            float cosMax = cos(max(f.sunDirection.w, 1e-4));
            float3 axis = f.sunDirection.xyz;
            float3 t, bt;
            orthonormalBasis(axis, t, bt);
            float cosT = 1.0 - nextFloat(rng) * (1.0 - cosMax);
            float sinT = sqrt(max(0.0, 1.0 - cosT * cosT));
            float phi = 2.0 * kPi * nextFloat(rng);
            dir = -normalize(t * (sinT * cos(phi)) + bt * (sinT * sin(phi)) + axis * cosT);
            flux = f.sunRadiance.rgb;
#ifdef NOVA_REFERENCE_CAUSTICS
            flux *= cosT;  // flux through the fixed plane perpendicular to the disc axis
#endif
        }
        for (uint j = groupStart; j < groupStart + groupCount; j++)
        {
            CausticEmitter o = p.emitters[j];
            float3 d = origin - o.origin.xyz;
            float lu = dot(o.axisU.xyz, o.axisU.xyz), lv = dot(o.axisV.xyz, o.axisV.xyz);
            if (abs(dot(d, o.axisU.xyz)) <= lu && abs(dot(d, o.axisV.xyz)) <= lv)
                density += o.info.y / o.info.x;
        }
    }
    else
    {
        light = p.lights[(uint)e.info.z];
        origin = light.position;
        float3 axis = e.axisV.xyz;
        float3 t, bt;
        orthonormalBasis(axis, t, bt);
        float cosT = 1.0 - nextFloat(rng) * (1.0 - e.axisV.w);
        float sinT = sqrt(max(0.0, 1.0 - cosT * cosT));
        float phi = 2.0 * kPi * nextFloat(rng);
        dir = normalize(t * (sinT * cos(phi)) + bt * (sinT * sin(phi)) + axis * cosT);
        for (uint j = groupStart; j < groupStart + groupCount; j++)
        {
            CausticEmitter o = p.emitters[j];
            if (dot(dir, o.axisV.xyz) >= o.axisV.w)
                density += o.info.y / o.info.x;
        }
        flux = light.color;
        if (light.type == 1u)
            flux *= smoothstep(light.spotCosOuter, light.spotCosInner, dot(dir, light.direction));
        if (light.ies != kInvalid || light.cookie != kInvalid)
        {
            SamplerState profileSampler = p.linearClamp;
            flux *= lightProfile(light, dir, profileSampler);
        }
    }
    if (density <= 0.0 || !all(isfinite(flux)) || luminance(flux) <= 0.0)
        return;
    flux /= float(p.photons) * density;

    float3 thr = float3(1, 1, 1);
#ifdef NOVA_REFERENCE_ATMOSPHERE
    if (!isLocal)
        thr *= referenceAtmosphereTransmittance(air, origin, -dir, 1e30);
#endif
#ifdef NOVA_REFERENCE_FOG
    ReferenceFog fog = loadReferenceFog(p.fogData);
    sc.fog = fog;
    // The emission plane only bounds geometry. Fog on the sun side of it still attenuates the incoming light.
    if (!isLocal)
        thr *= referenceFogTransmittance(fog, origin, -dir, 1e30, false, rng);
#endif
    bool inMedium = false;
    float3 sigmaA = float3(0, 0, 0);
    float pathLength = 0.0;
    for (uint step = 0u; step < p.maxSteps; step++)
    {
        HitInfo hit;
        if (!traceClosest(sc, origin, dir, 1e30, rng, hit))
            return;
        pathLength += hit.t;
#ifdef NOVA_REFERENCE_FOG
        thr *= referenceFogTransmittance(fog, origin, dir, hit.t, false, rng);
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
        if (!inMedium)
            thr *= referenceAtmosphereTransmittance(air, origin, dir, hit.t);
#endif
        if (inMedium)
            thr *= volumeTransmittance(sigmaA, hit.t);
        SurfaceHit h = shadeAt(sc, hit, dir);
        if (h.unlit)
            return;
        bool glass = h.s.transmission > 0.5;
        bool mirror = !glass && h.s.metalness > 0.5 && h.s.roughness <= kCausticMaxRoughness;
        if (!glass && !mirror)
        {
            if (step == 0u)
                return;   // the light reaches this surface directly: the shadow rays handle it
            float3 power = flux * thr;
            if (isLocal)
                power *= rangeWindow(pathLength, light.range);
            if (all(isfinite(power)))
            {
#ifdef NOVA_REFERENCE_CAUSTICS
                // E[floor(x + U)] = x. Share the offset to preserve RGB neutrality.
                float rounding = nextFloat(rng);
#else
                float rounding = 0.5;
#endif
                view.deposit(f, h.position, h.s.geometricNormal, power, rounding);
            }
            return;
        }
        float3 v = -dir;
        if (glass)
        {
            BsdfInputs bs = (BsdfInputs)0;
            float rough = max(h.s.roughness, kMinRoughness);
            bs.alpha = rough * rough;
            float3 l, w;
            bool refracted;
            if (!ptSampleDielectric(bs, h, v, rng, l, w, refracted))
                return;
            float eta = h.fromInside ? h.s.ior : 1.0 / h.s.ior;
            thr *= w / (refracted ? eta * eta : 1.0);   // flux, not radiance: the n^2 scale of the radiance does not apply
            origin = offsetOrigin(h, refracted ? -h.s.geometricNormal : h.s.geometricNormal);
            dir = l;
            if (refracted)
            {
                if (h.fromInside)
                    inMedium = false;
                else
                {
                    inMedium = true;
                    float depth = max(h.s.transmissionDepth, 0.0);
                    sigmaA = volumeAbsorption(h.s.transmissionColor, depth);
                }
            }
        }
        else
        {
            BsdfInputs bs = makeBsdf(h.s, v, dfgTable, dfgSampler);
            thr *= min(bs.specAlbedo + bs.fmsEms, float3(1, 1, 1));
            float3 next, nextOrigin;
            if (!sampleSpecularDirection(h, dir, rng, next, nextOrigin))
                return;
            dir = next;
            origin = nextOrigin;
        }
        float m = max(thr.x, max(thr.y, thr.z));
#ifdef NOVA_REFERENCE_CAUSTICS
        // A low throughput does not imply a low contribution: flux includes the source irradiance.
        if (m <= 0.0)
            return;
#else
        if (m < 0.01)
            return;
#endif
        if (step >= 3u)
        {
            float q = clamp(m, 0.1, 1.0);
            if (nextFloat(rng) > q)
                return;
            thr /= q;
        }
    }
}
