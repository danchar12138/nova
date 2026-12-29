// ReSTIR DI pass A: rebuilds the surface of every pixel (visibility buffer), draws candidates from the lights of its grid cell (resampled importance
// sampling), traces one shadow ray for the winner and merges it with last frame's reservoir (temporal reuse). Also writes the G-buffer
// pass B and the next frame read.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.surface;
import nova.rtscene;
import nova.restirdata;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<Texture2D<uint2>> visibility;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
    DescriptorHandle<StructuredBuffer<uint>> table;
    DescriptorHandle<RWStructuredBuffer<float4>> reservoirOut;
    DescriptorHandle<RWTexture2D<uint4>> geomOut;
    DescriptorHandle<RWTexture2D<float4>> geomB;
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
    uint2 vis = p.visibility.Load(int3(id.xy, 0));
    p.geomOut[id.xy] = uint4(0, 0, 0, 0);
    p.geomB[id.xy] = float4(0, 0, 0, 0);
    if (vis.x == 0)
    {
        rsStore(p.reservoirOut, pixelIndex, rsEmpty());
        return;
    }
    float2 pixelNdc = (float2(id.xy) + 0.5) * f.screen.zw * float2(2, -2) + float2(-1, 1);
    EnvData env = p.env[0];
    SurfaceSample ss = evalSurface(vis, id.xy, f, pixelNdc, p.instances, p.materials, env.virtualGeometry, env.decals);
    if ((ss.materialFlags & 2u) != 0)
    {
        rsStore(p.reservoirOut, pixelIndex, rsEmpty());
        return;
    }
    float3 P = ss.position;
    float3 N = ss.s.normal;
    p.geomOut[id.xy] = rsPackGeom(P, N, ss.s.roughness);
    p.geomB[id.xy] = float4(ss.s.baseColor, ss.s.metalness);

    StructuredBuffer<uint> table = p.table;
    StructuredBuffer<RestirParams> paramBuffer = DescriptorHandle<StructuredBuffer<RestirParams>>(uint2(table[kRsParams], 0));
    RestirParams rp = paramBuffer[0];
    StructuredBuffer<float4> cloudPos = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsCloudPos], 0));
    StructuredBuffer<float4> cloudCol = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsCloudCol], 0));
    StructuredBuffer<float4> tris = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsTris], 0));
    Texture2D<float4> dfgTable = p.dfg;
    SamplerState dfgSampler = p.linearClamp;
    BsdfInputs b = makeBsdf(ss.s, ss.viewDir, dfgTable, dfgSampler);

    RtScene sc;
    sc.instances = p.instances; sc.materials = p.materials; sc.lights = p.lights; sc.env = p.env; sc.tlas = p.tlas; sc.linearClamp = p.linearClamp;
    Rng rng = makeRng(id.xy, f.frameIndex * 13u + 1u);

    bool direct;
    Reservoir r = rsInitial(table, rp, cloudPos, cloudCol, tris, sc, b, P, ss.s.geometricNormal, rng, direct);
    if (direct)
    {
        float3 d = 0, sp = 0;
        if (r.W > 0.0)
        {
            LightEval e = rsEvalLight(cloudPos, cloudCol, tris, rp.cloudCount, r.light, r.uv, P);
            evalDirectSplit(b, e.L, e.Li, d, sp);
        }
        p.geomOut[id.xy] = uint4(0,0,0,kRsDirect);
        p.reservoirOut[pixelIndex * 2] = float4(min(d, rp.misc.z), 1);
        p.reservoirOut[pixelIndex * 2 + 1] = float4(min(sp, rp.misc.z), 0);
        return;
    }

    // Temporal reuse: last frame's reservoir of the pixel this surface was at.
    Reservoir s = rsEmpty();
    float weightCur = r.light == kNoLight ? 0.0 : r.pHat * r.W * r.M;
    if (r.light != kNoLight)
        rsUpdate(s, r.light, r.uv, weightCur, r.pHat, nextFloat(rng));
    s.M = r.M;
    if ((rp.flags & 1u) == 0)
    {
        float2 prevUv = (float2(id.xy) + 0.5) * f.screen.zw + ss.motion;
        int2 prevPx = int2(floor(prevUv * float2(size)));
        if (all(prevPx >= 0) && all(prevPx < int2(size)))
        {
            Texture2D<uint4> geomPrevTex = DescriptorHandle<Texture2D<uint4>>(uint2(table[kRsGeomPrev], 0));
            Geom g = rsUnpackGeom(geomPrevTex.Load(int3(prevPx, 0)));
            float viewDist = length(P - f.cameraPosition.xyz);
            if (g.valid && dot(g.normal, N) > 0.9 && distance(g.position, P) < 0.03 * viewDist + 0.01)
            {
                StructuredBuffer<float4> resPrev = DescriptorHandle<StructuredBuffer<float4>>(uint2(table[kRsReservoirPrev], 0));
                Reservoir q = rsLoad(resPrev, uint(prevPx.y) * size.x + uint(prevPx.x));
                float qM = min(q.M, rp.misc.y);
                if (q.light < rp.cloudCount + rp.triCount)
                {
                    LightEval e = rsEvalLight(cloudPos, cloudCol, tris, rp.cloudCount, q.light, q.uv, P);
                    float pHat = rsTarget(b, e);
                    rsUpdate(s, q.light, q.uv, pHat * q.W * qM, pHat, nextFloat(rng));
                    s.M += qM;
                }
                else if (q.light == kNoLight) s.M += qM;
            }
        }
    }
    s.W = (s.light != kNoLight && s.pHat > 0.0) ? s.wSum / (s.M * s.pHat) : 0.0;
    rsStore(p.reservoirOut, pixelIndex, s);
}
