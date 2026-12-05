// Reference path tracer (PLAN 4.9, P7): unidirectional path tracing with next event estimation for the sun and the local lights,
// GGX VNDF + cosine mixture sampling of the same BSDF the raster resolve evaluates (nova/pbr), the environment map and the uniform
// ambient as sky light. Rays are DXR 1.1 inline ray queries against the TLAS the renderer builds from the scene instances.
// One dispatch adds `sampleCount` samples per pixel to a running sum; the average (times the exposure) goes to `output`.
import nova.common;
import nova.pbr;
import nova.envlight;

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
};
ConstantBuffer<Params> p : register(b0);

// ---- random numbers ----------------------------------------------------------------------------------------------------
struct Rng
{
    uint state;
};

uint pcgHash(uint v)
{
    uint s = v * 747796405u + 2891336453u;
    uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

float nextFloat(inout Rng r)
{
    r.state = pcgHash(r.state);
    return float(r.state >> 8) * (1.0 / 16777216.0);
}

Rng makeRng(uint2 pixel, uint sampleIndex)
{
    Rng r;
    r.state = pcgHash(pixel.x + pcgHash(pixel.y + pcgHash(sampleIndex + 0x9e3779b9u)));
    return r;
}

// ---- sampling helpers -------------------------------------------------------------------------------------------------
void orthonormalBasis(float3 n, out float3 t, out float3 b)
{
    float s = n.z >= 0.0 ? 1.0 : -1.0;
    float a = -1.0 / (s + n.z);
    float c = n.x * n.y * a;
    t = float3(1.0 + s * n.x * n.x * a, s * c, -s * n.x);
    b = float3(c, s + n.y * n.y * a, -n.y);
}

float3 cosineHemisphere(float2 u)
{
    float r = sqrt(u.x);
    float phi = 2.0 * kPi * u.y;
    return float3(r * cos(phi), r * sin(phi), sqrt(max(0.0, 1.0 - u.x)));
}

// Heitz 2018: samples a visible GGX normal for the (tangent space) view vector `ve`.
float3 sampleGgxVndf(float3 ve, float alpha, float2 u)
{
    float3 vh = normalize(float3(alpha * ve.x, alpha * ve.y, ve.z));
    float lensq = vh.x * vh.x + vh.y * vh.y;
    float3 t1 = lensq > 0.0 ? float3(-vh.y, vh.x, 0.0) * rsqrt(lensq) : float3(1.0, 0.0, 0.0);
    float3 t2 = cross(vh, t1);
    float r = sqrt(u.x);
    float phi = 2.0 * kPi * u.y;
    float a = r * cos(phi);
    float b = r * sin(phi);
    float s = 0.5 * (1.0 + vh.z);
    b = (1.0 - s) * sqrt(max(0.0, 1.0 - a * a)) + s * b;
    float3 nh = a * t1 + b * t2 + sqrt(max(0.0, 1.0 - a * a - b * b)) * vh;
    return normalize(float3(alpha * nh.x, alpha * nh.y, max(0.0, nh.z)));
}

float smithG1(float nov, float alpha)
{
    float a2 = alpha * alpha;
    return 2.0 * nov / (nov + sqrt(a2 + (1.0 - a2) * nov * nov));
}

float luminance(float3 c) { return dot(c, float3(0.2126, 0.7152, 0.0722)); }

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

float4 sampleSlot0(MaterialData m, uint slot, float2 uv, float4 fallback)
{
    if (m.tex[slot] == kInvalid)
        return fallback;
    float4 t = m.uvTransform[slot];
    return texture2D(m.tex[slot]).SampleLevel(samplerState(m.sampler[slot]), uv * t.xy + t.zw, 0.0);
}

float hitOpacity(uint instance, uint prim, float2 b12)
{
    InstanceData inst = p.instances[instance];
    MaterialData m = p.materials[inst.material];
    if (m.tex[kTexBaseColor] == kInvalid)
        return m.baseColor.a;
    Triangle t = loadTriangle(inst, prim);
    float3 lambda = float3(1.0 - b12.x - b12.y, b12.x, b12.y);
    float2 uv = t.v0.uv0 * lambda.x + t.v1.uv0 * lambda.y + t.v2.uv0 * lambda.z;
    return m.baseColor.a * sampleSlot0(m, kTexBaseColor, uv, float4(1, 1, 1, 1)).a;
}

// Alpha tested and blended candidates: decide whether the candidate triangle counts as a hit.
bool acceptCandidate(uint instance, uint prim, float2 b12, inout Rng rng)
{
    InstanceData inst = p.instances[instance];
    MaterialData m = p.materials[inst.material];
    float a = hitOpacity(instance, prim, b12);
    if (m.alphaCutoff > 0.0)
        return a >= m.alphaCutoff;
    return nextFloat(rng) < a;
}

struct HitInfo
{
    uint instance;
    uint prim;
    float2 b12;
    float t;
};

bool traceClosest(float3 origin, float3 dir, float tMax, inout Rng rng, out HitInfo hit)
{
    RaytracingAccelerationStructure tlas = p.tlas;
    RayDesc ray;
    ray.Origin = origin;
    ray.Direction = dir;
    ray.TMin = 0.0;
    ray.TMax = tMax;
    RayQuery<RAY_FLAG_NONE> q;
    q.TraceRayInline(tlas, RAY_FLAG_NONE, 0xff, ray);
    while (q.Proceed())
    {
        if (q.CandidateType() == CANDIDATE_NON_OPAQUE_TRIANGLE)
        {
            if (acceptCandidate(q.CandidateInstanceID(), q.CandidatePrimitiveIndex(), q.CandidateTriangleBarycentrics(), rng))
                q.CommitNonOpaqueTriangleHit();
        }
    }
    hit = (HitInfo)0;
    if (q.CommittedStatus() != COMMITTED_TRIANGLE_HIT)
        return false;
    hit.instance = q.CommittedInstanceID();
    hit.prim = q.CommittedPrimitiveIndex();
    hit.b12 = q.CommittedTriangleBarycentrics();
    hit.t = q.CommittedRayT();
    return true;
}

bool occluded(float3 origin, float3 dir, float tMax, inout Rng rng)
{
    RaytracingAccelerationStructure tlas = p.tlas;
    RayDesc ray;
    ray.Origin = origin;
    ray.Direction = dir;
    ray.TMin = 0.0;
    ray.TMax = tMax;
    RayQuery<RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH> q;
    q.TraceRayInline(tlas, RAY_FLAG_NONE, 0xff, ray);
    while (q.Proceed())
    {
        if (q.CandidateType() == CANDIDATE_NON_OPAQUE_TRIANGLE)
        {
            if (acceptCandidate(q.CandidateInstanceID(), q.CandidatePrimitiveIndex(), q.CandidateTriangleBarycentrics(), rng))
                q.CommitNonOpaqueTriangleHit();
        }
    }
    return q.CommittedStatus() == COMMITTED_TRIANGLE_HIT;
}

// ---- surface at a hit -------------------------------------------------------------------------------------------------
struct SurfaceHit
{
    Surface s;
    float3 position;
    bool unlit;
};

SurfaceHit shadeAt(HitInfo hit, float3 rayDir)
{
    InstanceData inst = p.instances[hit.instance];
    MaterialData m = p.materials[inst.material];
    Triangle t = loadTriangle(inst, hit.prim);
    float3 lambda = float3(1.0 - hit.b12.x - hit.b12.y, hit.b12.x, hit.b12.y);

    SurfaceHit h;
    h.position = t.w0 * lambda.x + t.w1 * lambda.y + t.w2 * lambda.z;
    float2 uv = t.v0.uv0 * lambda.x + t.v1.uv0 * lambda.y + t.v2.uv0 * lambda.z;
    float3x3 normalMatrix = float3x3(inst.normalRow0.xyz, inst.normalRow1.xyz, inst.normalRow2.xyz);
    float3 nObject = t.v0.normal * lambda.x + t.v1.normal * lambda.y + t.v2.normal * lambda.z;
    float3 geometric = normalize(cross(t.w1 - t.w0, t.w2 - t.w0));
    if ((inst.flags & kInstanceMirrored) != 0)
        geometric = -geometric;
    float3 n = all(nObject == 0.0) ? geometric : normalize(mul(normalMatrix, nObject));
    // Surfaces are two sided in the path tracer: the normals always face the ray origin.
    if (dot(geometric, rayDir) > 0.0)
    {
        geometric = -geometric;
        n = -n;
    }

    float4 base = m.baseColor * sampleSlot0(m, kTexBaseColor, uv, float4(1, 1, 1, 1));
    float4 mr = sampleSlot0(m, kTexMetalRough, uv, float4(1, 1, 1, 1));
    float occlusion = lerp(1.0, sampleSlot0(m, kTexOcclusion, uv, float4(1, 1, 1, 1)).r, m.occlusionStrength);
    float3 emission = m.emission.rgb * sampleSlot0(m, kTexEmissive, uv, float4(1, 1, 1, 1)).rgb;

    if (m.tex[kTexNormal] != kInvalid)
    {
        float3 tn = sampleSlot0(m, kTexNormal, uv, float4(0.5, 0.5, 1, 1)).xyz * 2.0 - 1.0;
        tn.xy *= m.normalScale;
        float3 tangent, bitangent;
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
        n = normalize(tangent * tn.x + bitangent * tn.y + n * tn.z);
    }

    h.unlit = (m.flags & 2u) != 0;
    h.s.baseColor = base.rgb;
    h.s.metalness = saturate(m.metalness * mr.b);
    h.s.roughness = saturate(m.roughness * mr.g);
    h.s.normal = n;
    h.s.geometricNormal = geometric;
    h.s.occlusion = occlusion;
    h.s.emission = emission;
    h.s.coatWeight = m.coatWeight;
    h.s.coatRoughness = m.coatRoughness;
    h.s.ior = m.ior;
    h.s.opacity = base.a;
    return h;
}

float3 offsetOrigin(float3 position, float3 geometricNormal)
{
    return position + geometricNormal * (1e-3 + 2e-5 * max(abs(position.x), max(abs(position.y), abs(position.z))));
}

// ---- lights -----------------------------------------------------------------------------------------------------------
float3 ambientRadiance(FrameData f, float3 dir)
{
    return lerp(f.ambientGround.rgb, f.ambient.rgb, dir.y * 0.5 + 0.5) / kPi;
}

float3 skyLight(FrameData f, float3 dir)
{
    float3 sky = ambientRadiance(f, dir);
    EnvData env = p.env[0];
    if (env.present != 0)
        sky += envSpecular(env, dir, 0.0);
    return sky;
}

float3 backgroundColor(FrameData f, float3 dir)
{
    EnvData env = p.env[0];
    if (f.background.a > 1.5 && env.present != 0)
        return envSpecular(env, dir, 0.0);
    return f.background.a > 0.0 ? f.background.rgb : float3(0.0, 0.0, 0.0);
}

// Light arriving at the surface from the sun and the local lights, with shadow rays. `b` is the BSDF at the surface.
float3 directLight(BsdfInputs b, SurfaceHit h, FrameData f, inout Rng rng)
{
    float3 color = float3(0, 0, 0);
    float3 origin = offsetOrigin(h.position, h.s.geometricNormal);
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
        if (dot(l, h.s.geometricNormal) > 0.0 && !occluded(origin, l, 1e6, rng))
            color += evalDirect(b, l, f.sunRadiance.rgb);
    }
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
    }
    for (uint i = first; i < last; i++)
    {
        LightData light = p.lights[i];
        float3 l = light.direction;
        float atten = 1.0;
        float dist = 1e6;
        if (light.type != 2)
        {
            float3 toLight = light.position - h.position;
            float dist2 = max(dot(toLight, toLight), 1e-4);
            dist = sqrt(dist2);
            l = toLight / dist;
            atten = rangeWindow(dist, light.range) / dist2;
            if (light.type == 1)
                atten *= smoothstep(light.spotCosOuter, light.spotCosInner, dot(-l, light.direction));
        }
        if (atten > 0.0 && dot(l, h.s.geometricNormal) > 0.0 && !occluded(origin, l, dist - 2e-3, rng))
            color += evalDirect(b, l, light.color * atten) * scale;
    }
    return color;
}

// ---- the path ---------------------------------------------------------------------------------------------------------
float3 tracePath(float3 origin, float3 dir, inout Rng rng, FrameData f)
{
    float3 radiance = float3(0, 0, 0);
    float3 throughput = float3(1, 1, 1);
    Texture2D<float4> dfgTable = p.dfg;
    SamplerState dfgSampler = p.linearClamp;
    for (uint bounce = 0; bounce <= p.maxBounces; bounce++)
    {
        HitInfo hit;
        if (!traceClosest(origin, dir, 1e30, rng, hit))
        {
            radiance += throughput * (bounce == 0 ? backgroundColor(f, dir) : skyLight(f, dir));
            break;
        }
        SurfaceHit h = shadeAt(hit, dir);
        radiance += throughput * h.s.emission;
        if (h.unlit)
            break;

        float3 v = -dir;
        BsdfInputs b = makeBsdf(h.s, v, dfgTable, dfgSampler);
        // Direct light first (shadow rays), then the indirect bounce.
        radiance += throughput * directLight(b, h, f, rng) * h.s.occlusion;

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
    float exposure = f.environment.w;
    float3 sum = float3(0, 0, 0);
    for (uint s = 0; s < p.sampleCount; s++)
    {
        Rng rng = makeRng(id.xy, p.firstSample + s);
        float2 jitter = float2(nextFloat(rng), nextFloat(rng));
        float2 pixelNdc = (float2(id.xy) + jitter) * f.screen.zw * float2(2, -2) + float2(-1, 1);
        float4 far = mul(f.invViewProj, float4(pixelNdc, 0.001, 1.0));
        float3 dir = normalize(far.xyz / far.w - f.cameraPosition.xyz);
        float3 radiance = tracePath(f.cameraPosition.xyz, dir, rng, f);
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
