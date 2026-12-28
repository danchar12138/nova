// nova/rtscene: ray tracing access to the scene instances, shared by the reference path tracer (pathtrace.slang) and the DDGI probe
// tracer (ddgi.slang): random numbers, BSDF sampling helpers, triangle and material fetch at a hit, ray queries, sky and direct light.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.lightfn;
import nova.lightshadow;
import nova.matfx;
import nova.caustic;
import nova.vtex;
#ifdef NOVA_RAY_MODULES
import nova.raysurface;
NOVA_RAY_MODULES
#endif
#ifdef NOVA_REFERENCE_FOG
import nova.refmedium;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
import nova.atmosphere;
import nova.refatmosphere;
#endif
#ifdef NOVA_REFERENCE_ENVIRONMENT
__exported import nova.refenv;
#endif

/// Everything a ray needs: the scene buffers and the TLAS (all bindless handles of the caller's parameter block).
struct RtScene
{
#ifdef NOVA_REFERENCE_DISPERSION
    float dispersionBand;   // -1 red, 0 green, +1 blue; fixed through all interfaces of this path
#endif
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
    DescriptorHandle<SamplerState> linearClamp;
#ifdef NOVA_REFERENCE_FOG
    ReferenceFog fog;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
    AtmosphereData air;
#endif
#ifdef NOVA_REFERENCE_ENVIRONMENT
    ReferenceEnvironment referenceEnvironment;
#endif
};

__exported import nova.sampling;

// ---- scene access -----------------------------------------------------------------------------------------------------
struct Triangle
{
    Vertex v0;
    Vertex v1;
    Vertex v2;
    float3 w0;
    float3 w1;
    float3 w2;
};

Triangle loadTriangle(InstanceData inst, uint prim)
{
    ByteAddressBuffer vbuf = rawBuffer(inst.vertexBuffer);
    ByteAddressBuffer ibuf = rawBuffer(inst.indexBuffer);
    uint3 idx = ibuf.Load3(prim * 12);
    Triangle t;
    t.v0 = loadVertex(vbuf, idx.x);
    t.v1 = loadVertex(vbuf, idx.y);
    t.v2 = loadVertex(vbuf, idx.z);
    t.w0 = mul(inst.world, float4(t.v0.position, 1)).xyz;
    t.w1 = mul(inst.world, float4(t.v1.position, 1)).xyz;
    t.w2 = mul(inst.world, float4(t.v2.position, 1)).xyz;
    return t;
}

float4 sampleSlot0Raw(MaterialData m, uint slot, float4 uv, float4 fallback)
{
    if (m.tex[slot] == kInvalid)
        return fallback;
    if (vtIsVirtual(m.tex[slot]))
        return vtSample(m.tex[slot], m.sampler[slot], matSlotUv(m, slot, uv), float2(0, 0), float2(0, 0));
    return texture2D(m.tex[slot]).SampleLevel(samplerState(m.sampler[slot]), matSlotUv(m, slot, uv), 0.0);
}
float4 sampleSlot0Raw(MaterialData m, uint slot, float2 uv, float4 fallback)
{
    return sampleSlot0Raw(m, slot, float4(uv, uv), fallback);
}
float4 sampleSlot0(MaterialData m, uint slot, float4 uv, float4 fallback)
{
    float4 value = sampleSlot0Raw(m, slot, uv, fallback);
    if (slot == kTexMetalRough)
    {
        float4 metal = value;
        if (matUsesSeparateMetalness(m)) metal = sampleSlot0Raw(matMetalnessData(m), slot, uv, fallback);
        return matMetalRoughChannels(m, value, metal, fallback);
    }
    return value;
}
float4 sampleSlot0(MaterialData m, uint slot, float2 uv, float4 fallback)
{
    return sampleSlot0(m, slot, float4(uv, uv), fallback);
}


// Tightened triangles have the same primitive ID. Their last stream contains
// the three barycentric lower bounds per triangle, following packed XYZ positions.
float2 sourceBarycentrics(InstanceData inst, uint prim, float2 b12)
{
    if (inst.pad0 == 0 || (inst.flags & 64u) != 0) return b12;
    ByteAddressBuffer bounds = rawBuffer(inst.pad0 - 1);
    float3 lower = asfloat(bounds.Load3((inst.indexCount + prim) * 12));
    return lower.yz + (1.0 - lower.x - lower.y - lower.z) * b12;
}

float hitOpacity(RtScene sc, uint instance, uint prim, float2 b12)
{
    InstanceData inst = sc.instances[instance];
    MaterialData m = sc.materials[inst.material];
    bool needsTriangle = m.tex[kTexBaseColor] != kInvalid;
#ifdef NOVA_VERTEX_ALPHA
    needsTriangle = needsTriangle || matUsesVertexAlpha(m);
#endif
    if (!needsTriangle) return m.baseColor.a;
    Triangle t = loadTriangle(inst, prim);
    float alpha = m.baseColor.a;
#ifdef NOVA_VERTEX_ALPHA
    alpha *= matInterpolatedAlpha(m, t.v0.color.a, t.v1.color.a, t.v2.color.a, b12);
    if (m.tex[kTexBaseColor] == kInvalid) return alpha;
#endif
    float3 lambda = float3(1.0 - b12.x - b12.y, b12.x, b12.y);
    float2 uv = t.v0.uv0 * lambda.x + t.v1.uv0 * lambda.y + t.v2.uv0 * lambda.z;
    float2 uv1 = t.v0.uv1 * lambda.x + t.v1.uv1 * lambda.y + t.v2.uv1 * lambda.z;
    return alpha * sampleSlot0(m, kTexBaseColor, float4(uv, uv1), float4(1, 1, 1, 1)).a;
}

// Alpha tested and blended candidates: decide whether the candidate triangle counts as a hit.
bool acceptCandidate(RtScene sc, uint instance, uint prim, float2 b12, inout Rng rng, out bool partialCoverage)
{
    partialCoverage = false;
    InstanceData inst = sc.instances[instance];
    MaterialData m = sc.materials[inst.material];
    float a = hitOpacity(sc, instance, prim, sourceBarycentrics(inst, prim, b12));
    if (m.alphaCutoff > 0.0)
        return a >= m.alphaCutoff;
    partialCoverage = a > 0.0 && a < 1.0;
    return nextFloat(rng) < a;
}

bool acceptCandidate(RtScene sc, uint instance, uint prim, float2 b12, inout Rng rng)
{
    bool partialCoverage;
    return acceptCandidate(sc, instance, prim, b12, rng, partialCoverage);
}

struct HitInfo
{
    uint instance;
    uint prim;
    float2 b12;
    float t;
    float firstBlend; // nearest partially covered interface, including rejected samples
};

bool traceClosest(RtScene sc, float3 origin, float3 dir, float tMax, inout Rng rng, out HitInfo hit)
{
    RaytracingAccelerationStructure tlas = sc.tlas;
    RayDesc ray;
    ray.Origin = origin;
    ray.Direction = dir;
    ray.TMin = 0.0;
    ray.TMax = tMax;
    float firstBlend = tMax;
    RayQuery<RAY_FLAG_NONE> q;
    // Instances without TriangleCullDisable (closed stand-ins, Mesh.rayCullBack) lose their back faces; every other instance is two sided.
    q.TraceRayInline(tlas, RAY_FLAG_CULL_BACK_FACING_TRIANGLES, 0xff, ray);
    while (q.Proceed())
    {
        if (q.CandidateType() == CANDIDATE_NON_OPAQUE_TRIANGLE)
        {
            bool partialCoverage;
            bool accept = acceptCandidate(sc, q.CandidateInstanceID(), q.CandidatePrimitiveIndex(), q.CandidateTriangleBarycentrics(), rng, partialCoverage);
            if (partialCoverage) firstBlend = min(firstBlend, q.CandidateTriangleRayT());
            if (accept) q.CommitNonOpaqueTriangleHit();
        }
    }
    hit = (HitInfo)0;
    hit.firstBlend = firstBlend;
    if (q.CommittedStatus() != COMMITTED_TRIANGLE_HIT)
        return false;
    hit.instance = q.CommittedInstanceID();
    hit.prim = q.CommittedPrimitiveIndex();
    hit.b12 = sourceBarycentrics(sc.instances[hit.instance], hit.prim, q.CommittedTriangleBarycentrics());
    hit.t = q.CommittedRayT();
    if (hit.firstBlend > hit.t) hit.firstBlend = tMax; // traversal can visit hidden candidates first
    return true;
}

/// True when a ray from `origin` hits an instance whose mask bit is in `mask` before `tMax` (bit 0: every instance, bit 1: instances that cast shadows).
bool occludedMask(RtScene sc, float3 origin, float3 dir, float tMax, uint mask, inout Rng rng, out float blocker, bool nearest = true)
{
    RaytracingAccelerationStructure tlas = sc.tlas;
    RayDesc ray;
    ray.Origin = origin;
    ray.Direction = dir;
    ray.TMin = 0.0;
    ray.TMax = tMax;
    // Traversal order is not distance order. Only binary visibility may stop at the first hit.
    RayQuery<RAY_FLAG_NONE> q;
    uint flags = RAY_FLAG_CULL_BACK_FACING_TRIANGLES;
    if (!nearest) flags |= RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH;
    q.TraceRayInline(tlas, flags, mask, ray);
    while (q.Proceed())
    {
        if (q.CandidateType() == CANDIDATE_NON_OPAQUE_TRIANGLE)
        {
            if (acceptCandidate(sc, q.CandidateInstanceID(), q.CandidatePrimitiveIndex(), q.CandidateTriangleBarycentrics(), rng))
                q.CommitNonOpaqueTriangleHit();
        }
    }
    bool blocked = q.CommittedStatus() == COMMITTED_TRIANGLE_HIT;
    blocker = blocked ? q.CommittedRayT() : tMax;
    return blocked;
}

bool occludedMask(RtScene sc, float3 origin, float3 dir, float tMax, uint mask, inout Rng rng)
{
    float unused;
    return occludedMask(sc, origin, dir, tMax, mask, rng, unused, false);
}

bool occluded(RtScene sc, float3 origin, float3 dir, float tMax, inout Rng rng)
{
    return occludedMask(sc, origin, dir, tMax, 0xffu, rng);
}

// ---- surface at a hit -------------------------------------------------------------------------------------------------
#if defined(NOVA_REFERENCE_REFRACTIVE_MEDIA) || defined(NOVA_REFERENCE_CAUSTICS) || defined(NOVA_REFERENCE_FINITE_LIGHTS)
#define NOVA_BOUNDED_RAY_ORIGIN
#endif

struct SurfaceHit
{
    Surface s;
    float3 position;
#ifdef NOVA_BOUNDED_RAY_ORIGIN
    float3 positionError;
#endif
    bool unlit;
    bool backface;   // the ray hit the back of a single sided surface
    bool fromInside; // the ray hit the surface from behind (inside a closed object)
};

SurfaceHit shadeAt(RtScene sc, HitInfo hit, float3 rayDir)
{
    InstanceData inst = sc.instances[hit.instance];
    MaterialData m = sc.materials[inst.material];
    Triangle t = loadTriangle(inst, hit.prim);
    float3 lambda = float3(1.0 - hit.b12.x - hit.b12.y, hit.b12.x, hit.b12.y);

    SurfaceHit h;
#ifdef NOVA_BOUNDED_RAY_ORIGIN
    // Reconstruct in object space with the base vertex and world translation last.
    // DXR error bounds follow NVIDIA, Solving Self-Intersection Artifacts (2023).
    precise float3 edge1 = t.v1.position - t.v0.position;
    precise float3 edge2 = t.v2.position - t.v0.position;
    precise float3 objectPosition = t.v0.position + mad(hit.b12.x, edge1, hit.b12.y * edge2);
    precise float3 worldPosition;
    worldPosition.x = inst.world._m03 + mad(inst.world._m00, objectPosition.x, mad(inst.world._m01, objectPosition.y, inst.world._m02 * objectPosition.z));
    worldPosition.y = inst.world._m13 + mad(inst.world._m10, objectPosition.x, mad(inst.world._m11, objectPosition.y, inst.world._m12 * objectPosition.z));
    worldPosition.z = inst.world._m23 + mad(inst.world._m20, objectPosition.x, mad(inst.world._m21, objectPosition.y, inst.world._m22 * objectPosition.z));
    h.position = worldPosition;
    const float c0 = 5.9604644775390625e-8;
    const float c1 = 1.7881397695873602e-7;
    const float c2 = 1.1920931797249068e-7;
    float3 extent3 = abs(edge1) + abs(edge2) + abs(abs(edge1) - abs(edge2));
    float extent = max(extent3.x, max(extent3.y, extent3.z));
    float3 objectError = c0 * abs(t.v0.position) + c1 * extent;
    float3 translation = float3(inst.world._m03, inst.world._m13, inst.world._m23);
    float3x3 inverseLinear = transpose(float3x3(inst.normalRow0.xyz, inst.normalRow1.xyz, inst.normalRow2.xyz));
    // Include the hardware world-to-object transformation used during traversal.
    objectError += c2 * (mul(abs(inverseLinear), abs(worldPosition)) + abs(mul(inverseLinear, translation)));
    h.positionError = mul(abs((float3x3)inst.world), objectError)
        + c1 * mul(abs((float3x3)inst.world), abs(objectPosition)) + c2 * abs(translation);
#else
    h.position = t.w0 * lambda.x + t.w1 * lambda.y + t.w2 * lambda.z;
#endif
    float2 uv = t.v0.uv0 * lambda.x + t.v1.uv0 * lambda.y + t.v2.uv0 * lambda.z;
    float2 uv1 = t.v0.uv1 * lambda.x + t.v1.uv1 * lambda.y + t.v2.uv1 * lambda.z;
    float3x3 normalMatrix = float3x3(inst.normalRow0.xyz, inst.normalRow1.xyz, inst.normalRow2.xyz);
    float3 nObject = t.v0.normal * lambda.x + t.v1.normal * lambda.y + t.v2.normal * lambda.z;
    float3 geometric = normalize(cross(t.w1 - t.w0, t.w2 - t.w0));
    if ((inst.flags & kInstanceMirrored) != 0)
        geometric = -geometric;
    float3 n = all(nObject == 0.0) ? geometric : normalize(mul(normalMatrix, nObject));
    // Surfaces are two sided in the path tracer: the normals always face the ray origin.
    h.backface = false;
    bool fromInside = false;
    if (dot(geometric, rayDir) > 0.0)
    {
        fromInside = true;
        geometric = -geometric;
        n = -n;
        h.backface = (inst.flags & kInstanceDoubleSided) == 0;
    }

    // Tangent frame (normal map, height map, anisotropy, shading models).
    float3 tangent = float3(1, 0, 0), bitangent = float3(0, 0, 1);
    float2 eyeOffset = float2(0, 0);
    float eyeHanded = 1.0;
    bool needFrame = matHasCoatNormal(m) || m.tex[kTexNormal] != kInvalid || m.tex[kTexHeight] != kInvalid || m.tex[kTexDetailNormal] != kInvalid || m.layerA.y > 0.0 || m.model != 0u;
#ifdef NOVA_RAY_MODULES
    uint program = uint(m.emission.a);
    needFrame = needFrame || program != 0u;
#endif
    if (needFrame)
    {
        float handed = t.v0.tangent.w;
        if (handed != 0.0)
        {
            float3 tw = mul((float3x3)inst.world, t.v0.tangent.xyz * lambda.x + t.v1.tangent.xyz * lambda.y + t.v2.tangent.xyz * lambda.z);
            tangent = normalize(tw - n * dot(n, tw));
            bitangent = cross(n, tangent) * handed * (((inst.flags & kInstanceMirrored) != 0) ? -1.0 : 1.0);
        }
        else
        {
            // Tangent frame from the triangle's uv mapping.
            float3 e1 = t.w1 - t.w0, e2 = t.w2 - t.w0;
            float2 d1 = t.v1.uv0 - t.v0.uv0, d2 = t.v2.uv0 - t.v0.uv0;
            float det = d1.x * d2.y - d2.x * d1.y;
            float r = abs(det) > 1e-12 ? 1.0 / det : 0.0;
            float3 tr = (e1 * d2.y - e2 * d1.y) * r;
            float3 br = (e2 * d1.x - e1 * d2.x) * r;
            tangent = normalize(tr - n * dot(n, tr));
            bitangent = normalize(br - n * dot(n, br) - tangent * dot(tangent, br));
            if (!all(isfinite(tangent)) || !all(isfinite(bitangent)))
            {
                orthonormalBasis(n, tangent, bitangent);
            }
        }
        float3 viewTS = float3(dot(-rayDir, tangent), dot(-rayDir, bitangent), dot(-rayDir, n));
        if (m.tex[kTexHeight] != kInvalid && m.detail.x != 0.0)
        {
            if (matUsesUv1(m, kTexHeight)) {
                float3 heightT, heightB;
                matTriangleUvFrame(n, t.w1 - t.w0, t.w2 - t.w0, t.v1.uv1 - t.v0.uv1, t.v2.uv1 - t.v0.uv1, heightT, heightB);
                uv1 = matParallaxUv(m, uv1, float2(0), float2(0), float3(dot(-rayDir, heightT), dot(-rayDir, heightB), dot(-rayDir, n)));
            } else uv = matParallaxUv(m, uv, float2(0), float2(0), viewTS);
        }
        if (isEyeModel(m.model))
        {
            eyeOffset = uv - float2(0.5, 0.5);
            eyeHanded = t.v0.tangent.w != 0.0 ? t.v0.tangent.w * (((inst.flags & kInstanceMirrored) != 0) ? -1.0 : 1.0) : 1.0;
            uv = matEyeUv(m, uv, viewTS);
        }
    }

    float4 uvPair = float4(uv, uv1);
    float4 baseSample;
#ifdef NOVA_ANTITILE
    if ((m.flags & kMatAntiTile) != 0u)
        baseSample = antiTileAlbedo(m, matUv(m, kTexBaseColor, uvPair), float2(0, 0), float2(0, 0), true);
    else
#endif
        baseSample = sampleSlot0(m, kTexBaseColor, uvPair, float4(1, 1, 1, 1));
    float4 base = m.baseColor * baseSample;
#ifdef NOVA_VERTEX_ALPHA
    base.a *= matInterpolatedAlpha(m, t.v0.color.a, t.v1.color.a, t.v2.color.a, hit.b12);
#endif
    float4 mr = sampleSlot0(m, kTexMetalRough, uvPair, float4(1, 1, 1, 1));
    float occlusion = lerp(1.0, sampleSlot0(m, kTexOcclusion, uvPair, float4(1, 1, 1, 1)).r, m.occlusionStrength);
    float3 emission = m.emission.rgb * sampleSlot0(m, kTexEmissive, uvPair, float4(1, 1, 1, 1)).rgb;
#ifdef NOVA_UNLIT_COLOR_MAP
    if ((m.flags & 2u) != 0u) emission *= baseSample.rgb;
#endif
    if ((m.flags & kMatVertexColors) != 0u)
    {
        float3 vc = t.v0.color.rgb * lambda.x + t.v1.color.rgb * lambda.y + t.v2.color.rgb * lambda.z;
        if ((m.flags & 2u) != 0u)
            emission *= vc;
        else
            base.rgb *= vc;
    }

    float3 frameNormal = n;
    float3 normalT = tangent, normalB = bitangent;
    if (matUsesUv1(m, kTexNormal))
        matTriangleUvFrame(n, t.w1 - t.w0, t.w2 - t.w0, t.v1.uv1 - t.v0.uv1, t.v2.uv1 - t.v0.uv1, normalT, normalB);
    if (m.tex[kTexNormal] != kInvalid || m.tex[kTexDetailNormal] != kInvalid)
    {
        float3 tn = float3(0, 0, 1);
        if (m.tex[kTexNormal] != kInvalid)
        {
            tn = matNormalFromSample(m, sampleSlot0(m, kTexNormal, uvPair, float4(0.5, 0.5, 1, 1)).xyz);
            tn.xy *= matNormalScale(m);
        }
        tn = normalize(tn);
        float3 mapped = normalT * tn.x + normalB * tn.y + n * tn.z;
        if (m.tex[kTexDetailNormal] != kInvalid) {
            float3 detailT = tangent, detailB = bitangent;
            if (matUsesUv1(m, kTexDetailNormal))
                matTriangleUvFrame(n, t.w1 - t.w0, t.w2 - t.w0, t.v1.uv1 - t.v0.uv1, t.v2.uv1 - t.v0.uv1, detailT, detailB);
            float3 detail = matDetailSample(m, matUv(m, kTexDetailNormal, uvPair), float2(0), float2(0));
            mapped += (detailT * detail.x + detailB * detail.y) * m.detail.y;
        }
        n = normalize(mapped);
    }

    h.unlit = (m.flags & 2u) != 0;
    h.s = surfaceDefaults();
    h.s.baseColor = base.rgb;
    h.s.metalness = saturate(m.metalness * mr.b);
    h.s.roughness = saturate(m.roughness * mr.g);
    h.s.normal = n;
    if (matHasCoatNormal(m))
    {
        float3 texel = sampleSlot0(matCoatNormalData(m), kTexNormal, uvPair, float4(0.5, 0.5, 1, 1)).xyz;
        float3 coatT = tangent, coatB = bitangent;
        if (matUsesUv1(matCoatNormalData(m), kTexNormal))
            matTriangleUvFrame(frameNormal, t.w1 - t.w0, t.w2 - t.w0, t.v1.uv1 - t.v0.uv1, t.v2.uv1 - t.v0.uv1, coatT, coatB);
        h.s.coatNormal = coatFrameNormal(m, texel, coatT, coatB, frameNormal);
    }
    h.s.geometricNormal = geometric;
    h.s.occlusion = occlusion;
    h.s.emission = emission;
    h.s.coatWeight = m.coatWeight;
    h.s.coatRoughness = m.coatRoughness;
    h.s.ior = m.ior;
    h.s.opacity = base.a;
    applyMaterialExt(m, tangent, bitangent, h.s);
#ifdef NOVA_MATERIAL_ANISOTROPY_TEXTURE
    if (m.layerA.y > 0.0 && asuint(m.attenuationColor.w) != 0u)
    {
        MaterialData direction = matFrameView(m, asuint(m.attenuationColor.w));
        float3 texel = sampleSlot0(direction, kTexNormal, uvPair, float4(1, 0.5, 1, 1)).rgb;
        applyAnisotropyMap(m, texel, tangent, bitangent, h.s);
    }
#endif
    applyGroundContact(inst, m, h.position.y, h.s);
    float layerTransmission = applyMaterialLayerTextures(m, uvPair, float4(0), float4(0), h.s);
    h.s.transmission = layerTransmission;
#ifdef NOVA_REFERENCE_DISPERSION
    // KHR_materials_dispersion: Abbe number = 20 / dispersion. Apply the same band to entry,
    // exit, Fresnel and the refracted direction, including hits after reflection.
    if (layerTransmission > 0.0 && m.transmission.w > 0.0 && m.ior > 1.0)
        h.s.ior = max(1.0, m.ior + sc.dispersionBand * (m.ior - 1.0) * m.transmission.w * 0.025);
#endif
    h.s.transmissionColor = m.attenuationColor.rgb;
    h.s.transmissionDepth = m.transmission.z;
    h.fromInside = fromInside;
    if (isEyeModel(m.model))
        h.s.eyeInfo = float4(eyeOffset, eyeHanded, 0);
    if (isHairModel(m.model))
        h.s.modelParams.w = t.v0.uv1.x * lambda.x + t.v1.uv1.x * lambda.y + t.v2.uv1.x * lambda.z;   // the fibre radius (HairStrands writes it into uv1.x)
#ifdef NOVA_RAY_MODULES
    if (program != 0u)
    {
        RaySurface projectHit;
        projectHit.s = h.s;
        projectHit.s.modelParams = float4(0.0);
        projectHit.s.tangent = tangent;
        projectHit.params = m.modelParams;
        projectHit.position = h.position;
        projectHit.viewDir = -rayDir;
        projectHit.tangent = tangent;
        projectHit.bitangent = bitangent;
        projectHit.uv = uv;
        projectHit.color = t.v0.color * lambda.x + t.v1.color * lambda.y + t.v2.color * lambda.z;
        projectHit.instance = hit.instance;
        projectHit.primitive = hit.prim;
        projectHit.fromInside = fromInside;
        NOVA_RAY_CALLS
        // A committed hit cannot change visibility, geometry, model or medium boundaries.
        projectHit.s.geometricNormal = geometric;
        projectHit.s.opacity = h.s.opacity;
        projectHit.s.model = h.s.model;
        projectHit.s.modelParams = float4(0.0);
        projectHit.s.transmission = 0.0;
        h.s = projectHit.s;
    }
#endif
    return h;
}

/// Where a ray leaving a hair fibre toward `dir` starts: outside the fibre's cylinder (the fibre is a thin prism of triangles, a ray that starts on its
/// front face would hit its own back face), pushed out across the fibre by its radius `radius`, so the light that goes through the fibre (TT) is not
/// blocked by the fibre itself, only by other fibres and the head.
float3 hairRayOrigin(float3 position, float3 tangent, float radius, float3 dir)
{
    float3 t = normalize(tangent);
    float3 perp = dir - t * dot(dir, t);
    float pl = length(perp);
    float push = 2.0 * max(radius, 1e-4) + 1e-4;
    return pl > 1e-3 ? position + perp / pl * push : position + dir * push;
}

float3 offsetOrigin(float3 position, float3 geometricNormal)
{
    return position + geometricNormal * (1e-3 + 2e-5 * max(abs(position.x), max(abs(position.y), abs(position.z))));
}

/// Spawn outside the reconstructed triangle's floating-point uncertainty interval.
/// Other variants retain their existing origin policy and carry no error payload.
float3 offsetOrigin(SurfaceHit hit, float3 geometricNormal)
{
#ifdef NOVA_BOUNDED_RAY_ORIGIN
    float distance = dot(hit.positionError, abs(geometricNormal));
    precise float3 origin = mad(distance, geometricNormal, hit.position);
    // Round each component outward by one representable float after the offset.
    // Zero uses the smallest normal value because shader arithmetic may flush subnormals.
    for (uint axis = 0; axis < 3; ++axis)
    {
        float direction = geometricNormal[axis];
        if (direction != 0.0)
        {
            float value = origin[axis];
            if (abs(value) < 1.1754943508222875e-38)
                origin[axis] = direction > 0.0 ? 1.1754943508222875e-38 : -1.1754943508222875e-38;
            else
                origin[axis] = asfloat(asuint(value) + ((value > 0.0) == (direction > 0.0) ? 1u : 0xffffffffu));
        }
    }
    return origin;
#else
    return offsetOrigin(hit.position, geometricNormal);
#endif
}

// ---- lights -----------------------------------------------------------------------------------------------------------
float3 ambientRadiance(FrameData f, float3 dir)
{
    return lerp(f.ambientGround.rgb, f.ambient.rgb, dir.y * 0.5 + 0.5) / kPi;
}

float3 skyLight(RtScene sc, FrameData f, float3 dir)
{
    float3 sky = ambientRadiance(f, dir);
    EnvData env = sc.env[0];
#ifdef NOVA_REFERENCE_ENVIRONMENT
    sky += refEnvRadiance(sc.referenceEnvironment, env, dir);
#else
    if (env.present != 0)
        sky += envSpecular(env, dir, 0.0);
#endif
    return sky;
}

float3 backgroundColor(RtScene sc, FrameData f, float3 dir)
{
    EnvData env = sc.env[0];
#ifdef NOVA_REFERENCE_ENVIRONMENT
    if (f.background.a > 1.5 && env.present != 0)
        return refEnvRadiance(sc.referenceEnvironment, env, dir);
#else
    if (f.background.a > 1.5 && env.present != 0)
        return envSpecular(env, dir, 0.0);
#endif
    return f.background.a > 0.0 ? f.background.rgb : float3(0.0, 0.0, 0.0);
}

/// The caustic map (nova/caustic) is running this frame.
bool causticMapOn(RtScene sc)
{
#ifdef NOVA_NO_CAUSTIC
    return false;   // a pipeline of a scene that never had a caustic caster (the resolve pass, renderer.ts): the lookups below are compiled out
#endif
    uint table = sc.env[0].caustic;
    if (table == kInvalid)
        return false;
    StructuredBuffer<uint> t = DescriptorHandle<StructuredBuffer<uint>>(uint2(table, 0));
    return t[3] != 0u;
}

/// A surface the photon pass follows (nova/caustic_photons): glass and water, or a mirror like metal. Its reflections and refractions of the lights are in the
/// caustic map, so the next event estimation must not find them a second time.
bool isCausticCasterSurface(Surface s)
{
    return s.transmission > 0.5 || (s.metalness > 0.5 && s.roughness <= kCausticMaxRoughness);
}

#ifdef NOVA_REFERENCE_LEAVES
float3 leafReflectance(Surface s) { return saturate(s.baseColor); }
float3 leafTransmittance(Surface s) { return min(saturate(s.modelParams.rgb), 1.0 - leafReflectance(s)); }
#endif

struct DirectMedium
{
    bool volume;
#ifdef NOVA_REFERENCE_MEDIUM_LIGHTS
    bool dielectric;
    float3 sigmaA;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
    bool air;
    bool planet;
    float3 rayleigh;
    float3 mie;
#endif
};

float3 evalRayDirect(RtScene sc, BsdfInputs b, SurfaceHit h, float3 l, float3 irradiance, float distance, inout Rng rng, DirectMedium medium, bool sun = false)
{
#ifdef NOVA_REFERENCE_MEDIUM_LIGHTS
    if (medium.dielectric)
        irradiance *= volumeTransmittance(medium.sigmaA, sun ? 1e30 : distance);
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
#ifdef NOVA_REFERENCE_MEDIUM_LIGHTS
    if (!medium.dielectric)
#endif
        irradiance *= referenceAtmosphereTransmittance(sc.air, h.position, l, sun ? 1e30 : distance);
#endif
#ifdef NOVA_REFERENCE_FOG
    irradiance *= referenceFogTransmittance(sc.fog, h.position, l, sun ? 1e30 : distance, false, rng);
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
    if (medium.air)
        return irradiance * refAtmoScatterPhase(sc.air, medium.rayleigh, medium.mie, dot(l, b.n));
    if (medium.planet)
        return irradiance * sc.air.ground.rgb * (saturate(dot(l, b.n)) / kPi);
#endif
#ifdef NOVA_REFERENCE_FOG
    if (medium.volume && sun)
        irradiance *= sc.fog.sunScale;
    if (medium.volume)
        return irradiance * referenceFogPhase(sc.fog.anisotropy, dot(l, b.n));
#endif
#ifdef NOVA_REFERENCE_LEAVES
    if (h.s.model == kModelLeaf)
    {
        float cosine = dot(l, h.s.geometricNormal);
        return (cosine >= 0.0 ? leafReflectance(h.s) : leafTransmittance(h.s)) * irradiance * (abs(cosine) / kPi);
    }
#endif
    return evalDirect(b, l, irradiance);
}

float3 directRayOrigin(SurfaceHit h, bool hair, bool twoSided, float3 l, bool volume)
{
    if (volume)
        return h.position;
    if (hair)
        return hairRayOrigin(h.position, h.s.tangent, h.s.modelParams.w, l);
    float3 n = h.s.geometricNormal;
    return offsetOrigin(h, twoSided && dot(l, n) < 0.0 ? -n : n);
}

// Offset only the visibility ray, not the transport distance. Aim it back at the
// sampled endpoint and exclude that endpoint without removing a fixed length.
bool localOccluded(RtScene sc, float3 origin, float3 position, float3 l, float dist, inout Rng rng)
{
#ifdef NOVA_REFERENCE_FINITE_LIGHTS
    float3 delta = mad(l, dist, position - origin);
    float lengthToLight = length(delta);
    if (dot(delta, l) <= 0.0 || lengthToLight <= 0.0)
        return false;
    return occluded(sc, origin, delta / lengthToLight, asfloat(asuint(lengthToLight) - 1u), rng);
#else
    return occluded(sc, origin, l, dist - 2e-3, rng);
#endif
}

// Light arriving at the surface from the sun and the local lights, with shadow rays. `b` is the BSDF at the surface. With the caustic map on, a caster
// does not collect light (the map holds what reaches the diffuse surfaces through it).
float3 directLight(RtScene sc, BsdfInputs b, SurfaceHit h, FrameData f, inout Rng rng)
{
    return directLightEx(sc, b, h, f, rng, false, false);
}

float3 directLightEx(RtScene sc, BsdfInputs b, SurfaceHit h, FrameData f, inout Rng rng, bool casterLight, bool crisp, bool volume = false)
{
    DirectMedium medium = {};
    medium.volume = volume;
    return directLightTransport(sc, b, h, f, rng, casterLight, crisp, medium);
}

/// directLight; `casterLight` true keeps the sun and the lamps on a caster even with the caustic map on (the camera sees their glints in a mirror it looks at
/// directly, which no photon carries to the eye); `crisp` true reads the caustic map bilinearly (the surface the camera sees), false with one randomly
/// placed voxel (light that is bounced on, or seen in a mirror: the noise is averaged by what consumes it).
float3 directLightTransport(RtScene sc, BsdfInputs b, SurfaceHit h, FrameData f, inout Rng rng, bool casterLight, bool crisp, DirectMedium medium)
{
    float3 color = float3(0, 0, 0);
    if (!casterLight && isCausticCasterSurface(h.s) && causticMapOn(sc))
        return color;
    bool hair = isHairModel(b.model);   // fibres are lit from both sides (TT) and start their shadow rays outside the cylinder
    bool volume = medium.volume;
    bool twoSided = volume;
#ifdef NOVA_REFERENCE_LEAVES
    twoSided = twoSided || h.s.model == kModelLeaf;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
    if (any(sc.air.sunE.rgb > 0.0))
    {
        float3 l = refAtmoSolarDirection(sc.air, rng);
        if ((hair || twoSided || dot(l, h.s.geometricNormal) > 0.0) && !occluded(sc, directRayOrigin(h, hair, twoSided, l, volume), l, 1e30, rng))
            color += evalRayDirect(sc, b, h, l, refAtmoSolarNee(sc.air), 1e30, rng, medium, true);
    }
#endif
    if (f.sunRadiance.w > 0.0)
    {
        float cosMax = cos(max(f.sunDirection.w, 1e-4));
        float3 axis = f.sunDirection.xyz;
        float3 t, bt;
        orthonormalBasis(axis, t, bt);
        float cosT = 1.0 - nextFloat(rng) * (1.0 - cosMax);
        float sinT = sqrt(max(0.0, 1.0 - cosT * cosT));
        float phi = 2.0 * kPi * nextFloat(rng);
        float3 l = normalize(t * (sinT * cos(phi)) + bt * (sinT * sin(phi)) + axis * cosT);
        if ((hair || twoSided || dot(l, h.s.geometricNormal) > 0.0) && !occluded(sc, directRayOrigin(h, hair, twoSided, l, volume), l, 1e6, rng))
            color += evalRayDirect(sc, b, h, l, f.sunRadiance.rgb, 1e6, rng, medium, true);
    }
    if (!hair && b.diffuse.x + b.diffuse.y + b.diffuse.z > 1e-4 && causticMapOn(sc))
    {
        // Caustics (nova/caustic): the light the photon pass brought to this surface through mirrors and glass, which no shadow ray can find.
        CausticView caustics = causticViewFromTable(sc.env[0].caustic);
        float3 irradiance;
        bool found = crisp ? caustics.lookup(f, h.position, h.s.geometricNormal, irradiance)
                           : caustics.lookupStochastic(f, h.position, h.s.geometricNormal, float2(nextFloat(rng), nextFloat(rng)), irradiance);
        if (found)
            color += b.diffuse * irradiance / kPi;
    }
#ifndef NOVA_NO_LOCAL_LIGHTS
    uint count = f.lightCount;
    if (count == 0)
        return color;
    bool sampleOne = count > 8;
    uint first = 0, last = count;
    float scale = 1.0;
    if (sampleOne)
    {
        first = min(count - 1, (uint)(nextFloat(rng) * float(count)));
        last = first + 1;
        scale = float(count);
        // Importance sampling by resampled importance sampling: up to kDirectCandidates lights drawn uniformly (all of them when there are few), one chosen
        // with probability proportional to its unshadowed contribution, so a plaza of lamps does not spend most paths on lights that are out of reach.
        const uint kDirectCandidates = 8u;
        uint candidates = min(count, kDirectCandidates);
        float sumWeight = 0.0, chosenWeight = 0.0;
        uint chosen = first;
        for (uint m = 0; m < candidates; m++)
        {
            uint c = count <= kDirectCandidates ? m : min(count - 1, (uint)(nextFloat(rng) * float(count)));
            float w = localLightImportance(sc.lights[c], h.position, h.s.normal);
            if (w <= 0.0)
                continue;
            sumWeight += w;
            if (nextFloat(rng) * sumWeight < w)
            {
                chosen = c;
                chosenWeight = w;
            }
        }
        if (chosenWeight <= 0.0)
            return color;
        first = chosen;
        last = chosen + 1;
        scale = sumWeight / chosenWeight * float(count) / float(candidates);
    }
    SamplerState profileSampler = sc.linearClamp;
    for (uint i = first; i < last; i++)
    {
        LightData light = sc.lights[i];
        if (light.type == 3)
        {
            // Rectangle: one point sampled uniformly on the emitting surface, shadow ray to it.
            float3 pointOnLight = light.position + light.right * ((nextFloat(rng) * 2.0 - 1.0) * light.halfWidth) + light.up * ((nextFloat(rng) * 2.0 - 1.0) * light.halfHeight);
            float3 toLight = pointOnLight - h.position;
#ifdef NOVA_REFERENCE_FINITE_LIGHTS
            float dist = length(toLight);
            if (dist <= 0.0)
                continue;
#else
            float dist = max(length(toLight), 1e-3);
#endif
            float3 l = toLight / dist;
            float cosEmit = dot(-l, light.direction);
            if ((light.flags & 1u) != 0u)
                cosEmit = abs(cosEmit);
            if (cosEmit > 0.0 && (hair || twoSided || dot(l, h.s.geometricNormal) > 0.0) && ((light.flags & 2u) == 0u || !localOccluded(sc, directRayOrigin(h, hair, twoSided, l, volume), h.position, l, dist, rng)))
            {
                float area = 4.0 * light.halfWidth * light.halfHeight;
                color += evalRayDirect(sc, b, h, l, light.color * (cosEmit * area / (dist * dist)), dist, rng, medium) * lightProfile(light, -l, profileSampler) * scale;
            }
            continue;
        }
        float3 l = light.direction;
        float atten = 1.0;
        float dist = 1e30; // secondary directional emitters are also at infinity
        float solid = 1.0;
        if (light.type != 2)
        {
            float3 toLight = light.position - h.position;
            float dist2 = localDistanceSquared(toLight);
            dist = sqrt(dist2);
#ifdef NOVA_REFERENCE_FINITE_LIGHTS
            if (dist <= 0.0 || dist <= light.radius)
                continue;
#endif
            l = toLight / dist;
            atten = rangeWindow(dist, light.range) / dist2;
            if (light.type == 1)
                atten *= spotWeight(light, dot(-l, light.direction));
            if (atten > 0.0 && (light.ies != kInvalid || light.cookie != kInvalid))
                atten *= lightProfile(light, -l, profileSampler);
            if (light.radius > 0.0 && dist > light.radius)
            {
                // Spherical emitter: sample a direction inside the cone it subtends; the intensity stays the same (radiance = I / (pi r^2)).
                float sinT = light.radius / dist;
                float cosT = sqrt(max(0.0, 1.0 - sinT * sinT));
                float3 t, bt;
                orthonormalBasis(l, t, bt);
#ifdef NOVA_REFERENCE_FINITE_LIGHTS
                // Omega * I/(pi r²) = (I/d²) * 2/(1 + cosT). Avoid subtracting nearly
                // equal floats for distant spheres and for the near intersection root.
                solid = 2.0 / (1.0 + cosT);
                float u = nextFloat(rng) * (sinT * sinT / (1.0 + cosT));
                float cs = 1.0 - u;
                float sn = sqrt(u * (2.0 - u));
                float root = sqrt(max(0.0, light.radius * light.radius - dist2 * sn * sn));
                dist = (dist - light.radius) * (dist + light.radius) / (dist * cs + root);
#else
                float cs = 1.0 - nextFloat(rng) * (1.0 - cosT);
                float sn = sqrt(max(0.0, 1.0 - cs * cs));
#endif
                float ph = 2.0 * kPi * nextFloat(rng);
                l = normalize(t * (sn * cos(ph)) + bt * (sn * sin(ph)) + l * cs);
            }
        }
        if (atten > 0.0 && (hair || twoSided || dot(l, h.s.geometricNormal) > 0.0) && (light.type == 2 || (light.flags & 2u) == 0u || !localOccluded(sc, directRayOrigin(h, hair, twoSided, l, volume), h.position, l, dist, rng)))
            color += evalRayDirect(sc, b, h, l, light.color * atten * solid, dist, rng, medium) * scale;
    }
#endif
    return color;
}
