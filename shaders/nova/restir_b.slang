// ReSTIR DI pass B: spatial reuse (merges the reservoirs of a few neighbours with similar surfaces), one shadow ray for the final choice, and the
// shading: the light the chosen sample contributes, as a diffuse and a specular part (before exposure), plus the reservoir the next frame reuses.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.restirdata;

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
    DescriptorHandle<StructuredBuffer<uint>> table;
    DescriptorHandle<RWTexture2D<float4>> outDiffuse;
    DescriptorHandle<RWTexture2D<float4>> outSpecular;
    DescriptorHandle<RWStructuredBuffer<float4>> reservoirOut;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    FrameData f = p.frame[0];
    uint2 size = uint2(f.screen.xy);
    if (id.x >= size.x || id.y >= size.y)
        return;
    uint pixelIndex = id.y * size.x + id.x;
    StructuredBuffer<uint> table = p.table;
    Texture2D<uint4> geomTex = DescriptorHandle<Texture2D<uint4>>(uint2(table[kRsGeomCur], 0));
    uint4 geometry = geomTex.Load(int3(id.xy, 0));
    Geom g = rsUnpackGeom(geometry);
    StructuredBuffer<float4> resA = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsReservoirA], 0));
    if (geometry.w == kRsDirect)
    {
        p.outDiffuse[id.xy] = resA[pixelIndex * 2];
        p.outSpecular[id.xy] = resA[pixelIndex * 2 + 1];
        rsStore(p.reservoirOut, pixelIndex, rsEmpty());
        return;
    }
    p.outDiffuse[id.xy] = float4(0, 0, 0, 0);
    p.outSpecular[id.xy] = float4(0, 0, 0, 0);
    if (!g.valid)
    {
        rsStore(p.reservoirOut, pixelIndex, rsEmpty());
        return;
    }
    StructuredBuffer<RestirParams> paramBuffer = DescriptorHandle<StructuredBuffer<RestirParams>>(uint2(table[kRsParams], 0));
    RestirParams rp = paramBuffer[0];
    StructuredBuffer<float4> cloudPos = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsCloudPos], 0));
    StructuredBuffer<float4> cloudCol = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsCloudCol], 0));
    StructuredBuffer<float4> tris = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsTris], 0));
    Texture2D<float4> geomB = DescriptorHandle<Texture2D<float4>>(uint2(table[kRsGeomB], 0));

    float3 P = g.position;
    float4 mat = geomB.Load(int3(id.xy, 0));
    Surface sf = surfaceDefaults();
    sf.baseColor = mat.rgb;
    sf.metalness = mat.a;
    sf.roughness = g.roughness;
    sf.normal = g.normal;
    sf.geometricNormal = g.normal;
    sf.occlusion = 1.0;
    sf.emission = float3(0, 0, 0);
    sf.coatWeight = 0.0;
    sf.coatRoughness = 0.0;
    sf.ior = 1.5;
    sf.opacity = 1.0;
    float3 viewDir = cameraViewDirection(f, P);
    Texture2D<float4> dfgTable = p.dfg;
    SamplerState dfgSampler = p.linearClamp;
    BsdfInputs b = makeBsdf(sf, viewDir, dfgTable, dfgSampler);
    Rng rng = makeRng(id.xy, f.frameIndex * 17u + 7u);

    Reservoir own = rsLoad(resA, pixelIndex);
    Reservoir s = rsEmpty();
    if (own.light != kNoLight)
        rsUpdate(s, own.light, own.uv, own.pHat * own.W * own.M, own.pHat, nextFloat(rng));
    float totalM = own.M;
    float viewDist = length(P - f.cameraPosition.xyz);
    for (uint k = 0; k < 3; k++)
    {
        float a = nextFloat(rng) * 6.2831853, rad = sqrt(nextFloat(rng)) * rp.misc.x;
        int2 q = int2(id.xy) + int2(round(cos(a) * rad), round(sin(a) * rad));
        if (any(q < 0) || any(q >= int2(size)) || all(q == int2(id.xy)))
            continue;
        Geom gq = rsUnpackGeom(geomTex.Load(int3(q, 0)));
        if (!gq.valid || dot(gq.normal, g.normal) < 0.9 || distance(gq.position, P) > 0.03 * viewDist + 0.01)
            continue;
        Reservoir rn = rsLoad(resA, uint(q.y) * size.x + uint(q.x));
        totalM += rn.M;
        if (rn.light == kNoLight)
            continue;
        LightEval e = rsEvalLight(cloudPos, cloudCol, tris, rp.cloudCount, rn.light, rn.uv, P);
        float pHat = rsTarget(b, e);
        rsUpdate(s, rn.light, rn.uv, pHat * rn.W * rn.M, pHat, nextFloat(rng));
    }
    s.M = totalM;
    s.W = (s.light != kNoLight && s.pHat > 0.0) ? s.wSum / (s.M * s.pHat) : 0.0;

    if (s.W > 0.0)
    {
        LightEval e = rsEvalLight(cloudPos, cloudCol, tris, rp.cloudCount, s.light, s.uv, P);
        RtScene sc;
        sc.instances = p.instances; sc.materials = p.materials; sc.lights = p.lights; sc.env = p.env; sc.tlas = p.tlas; sc.linearClamp = p.linearClamp;
        if (occludedMask(sc, offsetOrigin(P, g.normal), e.L, e.dist - max(0.01, 0.004 * e.dist), 2u, rng))
            s.W = 0.0;
        else
        {
            float3 d, sp;
            evalDirectSplit(b, e.L, e.Li * s.W, d, sp);
            float cap = rp.misc.z;
            p.outDiffuse[id.xy] = float4(min(d, cap), 0);
            p.outSpecular[id.xy] = float4(min(sp, cap), 0);
        }
    }
    s.M = min(s.M, rp.misc.y);
    rsStore(p.reservoirOut, pixelIndex, s);
}
