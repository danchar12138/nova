// ReSTIR GI pass T (nova/restirgi): temporal reuse. The reservoir the resolve pass wrote for this pixel (one new sample) is merged, in place, with the
// reservoir of the same surface point in the previous frame (found by the motion vector, accepted when position and normal agree); a reused sample
// must still be visible from the point. Resampling with the unbiased normalisation: W = sum(M_i p^(y_i) W_i) / (p^(y) Z).
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.restirgi;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
    DescriptorHandle<RWTexture2D<float2>> motion;
    DescriptorHandle<RWStructuredBuffer<uint4>> resCur;
    DescriptorHandle<RWStructuredBuffer<uint4>> resPrev;
    DescriptorHandle<RWStructuredBuffer<uint4>> geoCur;
    DescriptorHandle<RWStructuredBuffer<uint4>> geoPrev;
    uint2 size;
    uint fresh;       // 1: no usable history (first frame, camera cut, resize)
    float historyCap; // M of a temporal reservoir is limited to this
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    uint index = id.y * p.size.x + id.x;
    RWStructuredBuffer<uint4> resCur = p.resCur, resPrev = p.resPrev, geoCur = p.geoCur, geoPrev = p.geoPrev;
    GiReservoir cur = giLoad(resCur, index);
    if ((cur.flags & kGiValid) == 0u)
        return;
    FrameData f = p.frame[0];
    GiGeo gq = giLoadGeo(geoCur, index);
    if (p.fresh != 0u)
        return;
    RtScene sc;
    sc.instances = p.instances; sc.materials = p.materials; sc.lights = p.lights; sc.env = p.env; sc.tlas = p.tlas; sc.linearClamp = p.linearClamp;
    RWTexture2D<float2> motion = p.motion;

    float2 prevUv = (float2(id.xy) + 0.5) / float2(p.size) + motion[id.xy];
    int2 pp = int2(floor(prevUv * float2(p.size)));
    if (any(pp < 0) || any(pp >= int2(p.size)))
        return;
    uint prevIndex = uint(pp.y) * p.size.x + uint(pp.x);
    GiReservoir prev = giLoad(resPrev, prevIndex);
    GiGeo gp = giLoadGeo(geoPrev, prevIndex);
    if ((prev.flags & kGiValid) == 0u || gp.valid == 0u || dot(gp.n, gq.n) < 0.9)
        return;
    float depth = length(gq.pos - f.cameraPosition.xyz);
    if (length(gp.pos - gq.pos) > 0.03 * depth + 0.01)
        return;
    prev.M = min(prev.M, p.historyCap);
    float3 dirP;
    giDirection(prev, gq.pos, dirP);
    float hatP = giTarget(prev, dirP, gq.n);
    if (hatP <= 0.0 || prev.W <= 0.0 || !isfinite(prev.W))
        return;
    Rng rng = makeRng(id.xy, f.frameIndex * 31u + 17u);
    float3 origin = offsetOrigin(gq.pos, gq.n);
    float tMax = (prev.flags & kGiSky) != 0u ? 1e30 : length(prev.xs - origin) - 2e-3;
    if (occludedMask(sc, origin, dirP, tMax, 1u, rng))
        return;

    float3 dirC;
    giDirection(cur, gq.pos, dirC);
    float wCur = giTarget(cur, dirC, gq.n) * cur.W * cur.M;
    float wPrev = hatP * prev.W * prev.M;
    float sum = wCur + wPrev;
    GiReservoir y = cur;
    float hatY = giTarget(cur, dirC, gq.n);
    if (nextFloat(rng) * sum < wPrev)
    {
        y = prev;
        hatY = hatP;
    }
    float z = cur.M + prev.M;
    y.W = hatY > 0.0 ? sum / (hatY * z) : 0.0;
    y.M = min(z, p.historyCap);
    y.flags |= kGiValid;
    giStore(resCur, index, y);
}
