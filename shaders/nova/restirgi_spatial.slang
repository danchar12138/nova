// ReSTIR GI pass S (nova/restirgi): spatial reuse and shading. The reservoir of this pixel (after the temporal pass) is merged with those of a few
// neighbours that have a similar surface: each candidate sample is re-evaluated at this pixel (target function, Jacobian, visibility ray); the chosen
// sample's visibility from the other candidates enters the normalisation Z, so the estimate stays unbiased. The result replaces the single cosine
// bounce the resolve pass added to the lighting: the difference (new - initial) times the diffuse factors is added to the HDR colour and to the
// diffuse signal the denoiser reads. The reservoirs before this pass (not the merged result) are the history of the next frame.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.hybrid;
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
    DescriptorHandle<RWStructuredBuffer<uint4>> resCur;
    DescriptorHandle<RWStructuredBuffer<uint4>> geoCur;
    DescriptorHandle<RWTexture2D<float4>> diffuseSignal;
    DescriptorHandle<RWTexture2D<float4>> diffuseFactor;
    DescriptorHandle<RWTexture2D<float4>> viewZ;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    uint signalOnly; // Coverage keeps the other surfaces in HDR until denoising.
    uint neighbors;   // spatial candidates (0: none)
    float radius;     // pixels
};
ConstantBuffer<Params> p : register(b0);

static const uint kMaxNeighbors = 8u;

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    uint2 size = uint2(p.frame[0].screen.xy);
    if (any(id.xy >= size))
        return;
    uint index = id.y * size.x + id.x;
    RWStructuredBuffer<uint4> resCur = p.resCur, geoCur = p.geoCur;
    GiReservoir self = giLoad(resCur, index);
    GiGeo gq = giLoadGeo(geoCur, index);
    if ((self.flags & kGiValid) == 0u || gq.valid == 0u)
        return;
    FrameData f = p.frame[0];
    RtScene sc;
    sc.instances = p.instances; sc.materials = p.materials; sc.lights = p.lights; sc.env = p.env; sc.tlas = p.tlas; sc.linearClamp = p.linearClamp;
    Rng rng = makeRng(id.xy, f.frameIndex * 37u + 5u);
    float3 originQ = offsetOrigin(gq.pos, gq.n);
    float depth = length(gq.pos - f.cameraPosition.xyz);

    GiReservoir cand[kMaxNeighbors + 1];
    GiGeo candGeo[kMaxNeighbors + 1];
    float candHat[kMaxNeighbors + 1];
    uint count = 0;
    float3 dirSelf;
    giDirection(self, gq.pos, dirSelf);
    float hatSelf = giTarget(self, dirSelf, gq.n);
    float sum = 0.0;
    uint chosen = 0;
    // Candidate 0 is this pixel's own reservoir (its sample is already known to be visible and above the horizon).
    cand[0] = self; candGeo[0] = gq; candHat[0] = hatSelf;
    float wSelf = hatSelf * self.W * self.M;
    sum = wSelf;
    count = 1;
    float selectedW = wSelf;
    uint nb = min(p.neighbors, kMaxNeighbors);
    for (uint k = 0; k < nb; k++)
    {
        float a = 2.0 * kPi * nextFloat(rng), r = p.radius * sqrt(nextFloat(rng));
        int2 np = int2(id.xy) + int2(round(cos(a) * r), round(sin(a) * r));
        if (any(np < 0) || any(np >= int2(size)) || all(np == int2(id.xy)))
            continue;
        uint ni = uint(np.y) * size.x + uint(np.x);
        GiReservoir rk = giLoad(resCur, ni);
        GiGeo gk = giLoadGeo(geoCur, ni);
        if ((rk.flags & kGiValid) == 0u || gk.valid == 0u || dot(gk.n, gq.n) < 0.9 || rk.W <= 0.0 || !isfinite(rk.W))
            continue;
        if (abs(dot(gk.pos - gq.pos, gq.n)) > 0.02 * depth + 0.01)
            continue;
        float j = giJacobian(rk, gk.pos, gq.pos);
        if (!(j > 0.1 && j < 10.0))
            continue;
        float3 dirK;
        giDirection(rk, gq.pos, dirK);
        float hatK = giTarget(rk, dirK, gq.n);
        if (hatK <= 0.0)
            continue;
        float tMax = (rk.flags & kGiSky) != 0u ? 1e30 : length(rk.xs - originQ) - 2e-3;
        if (occludedMask(sc, originQ, dirK, tMax, 1u, rng))
            continue;
        float w = hatK * rk.W * rk.M * j;
        sum += w;
        cand[count] = rk; candGeo[count] = gk; candHat[count] = hatK;
        if (nextFloat(rng) * sum < w)
        {
            chosen = count;
            selectedW = w;
        }
        count++;
    }
    GiReservoir y = cand[chosen];
    float3 dirY;
    giDirection(y, gq.pos, dirY);
    float hatY = candHat[chosen];
    // Z: the candidates for which the chosen sample is above the horizon and visible (this pixel passed both when it picked the sample).
    float z = 0.0;
    for (uint c = 0; c < count; c++)
    {
        if (c == chosen || c == 0u)
        {
            z += cand[c].M;
            continue;
        }
        GiGeo gc = candGeo[c];
        float3 dirFromC;
        giDirection(y, gc.pos, dirFromC);
        if (dot(gc.n, dirFromC) <= 0.0)
            continue;
        float3 oc = offsetOrigin(gc.pos, gc.n);
        float tm = (y.flags & kGiSky) != 0u ? 1e30 : length(y.xs - oc) - 2e-3;
        if (!occludedMask(sc, oc, dirFromC, tm, 1u, rng))
            z += cand[c].M;
    }
    float weight = hatY > 0.0 && z > 0.0 ? sum / (hatY * z) : 0.0;
    float3 gi = y.L * (max(dot(gq.n, dirY), 0.0) / kPi) * weight;
    if (!all(isfinite(gi)))
        gi = gq.init;
    float3 delta = (gi - gq.init) * gq.scale;
    if (p.signalOnly == 0)
    {
        RWTexture2D<float4> outTex = p.output;
        float4 c0 = outTex[id.xy];
        outTex[id.xy] = float4(max(c0.rgb + delta * sceneExposure(f, p.exposureState), 0.0), c0.a);
    }
    RWTexture2D<float4> sig = p.diffuseSignal, fac = p.diffuseFactor, vz = p.viewZ;
    float4 s0 = sig[id.xy];
    float3 factor = max(fac[id.xy].rgb, 1e-3);
    float3 lin = nrdYCoCgToLinear(s0.rgb) + delta / factor;
    float dist = (y.flags & kGiSky) != 0u ? 1e4 : length(y.xs - gq.pos);
    sig[id.xy] = nrdPackSignal(lin, nrdNormHitDist(dist, vz[id.xy].x, 1.0));
}
