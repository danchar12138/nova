// Auto exposure from a luminance histogram. Two dispatches:
//   histogram: a fixed lattice of 1024 x 576 samples of the (pre-exposed) HDR image, weighted toward the center, is counted into 256
//              bins of log2 luminance (bin 0 = darker than the range and ignored, bins 1..255 cover `minLog` .. `minLog + logRange`).
//              Each thread group counts into groupshared memory first, then adds its 256 counters to the global ones.
//   resolve:   one group averages the log luminance of the bins between the 40th and 90th percentile (so very dark areas and tiny
//              bright highlights do not steer the exposure), clears the histogram and moves the exposure toward key / average with
//              an exponential time constant. state[0].x = exposure multiplier applied by the lighting passes; y = measured average
//              luminance, z = target multiplier, w = multiplier used for the measured frame.
struct Params
{
    DescriptorHandle<Texture2D<float4>> hdr;
    DescriptorHandle<RWStructuredBuffer<float4>> state;
    DescriptorHandle<RWStructuredBuffer<uint>> bins;
    uint2 size;
    float deltaTime;
    float key;         // target mid-grey, 0.18
    float minExposure;
    float maxExposure;
    float speed;       // 1 / seconds
    uint reset;
    float minLog;      // log2 luminance of the lower end of the histogram
    float logRange;    // stops covered
    float lowPercent;  // 0.4
    float highPercent; // 0.9
};
ConstantBuffer<Params> p : register(b0);

static const uint kLatticeX = 1024;
static const uint kLatticeY = 576;

groupshared uint gBins[256];

[shader("compute")]
[numthreads(16, 16, 1)]
void histogram(uint3 gid : SV_GroupID, uint3 gtid : SV_GroupThreadID, uint3 id : SV_DispatchThreadID)
{
    uint t = gtid.y * 16 + gtid.x;
    gBins[t] = 0;
    GroupMemoryBarrierWithGroupSync();
    if (id.x < kLatticeX && id.y < kLatticeY)
    {
        float2 uv = (float2(id.xy) + 0.5) / float2(kLatticeX, kLatticeY);
        int2 px = int2(min(uv * float2(p.size), float2(p.size) - 1.0));
        Texture2D<float4> hdr = p.hdr;
        float3 c = hdr.Load(int3(px, 0)).rgb;
        float lum = dot(c, float3(0.2126, 0.7152, 0.0722));
        float lg = log2(max(lum, 1.0e-6));
        if (isfinite(lum) && lg >= p.minLog)
        {
            uint bin = 1 + min(254u, uint((lg - p.minLog) / p.logRange * 255.0));
            // Centre-weighted: the middle of the frame matters more than its edges.
            float2 d = uv * 2.0 - 1.0;
            uint w = uint((1.0 - 0.5 * saturate(dot(d, d))) * 16.0 + 0.5);
            InterlockedAdd(gBins[bin], w);
        }
    }
    GroupMemoryBarrierWithGroupSync();
    if (gBins[t] != 0)
    {
        RWStructuredBuffer<uint> bins = p.bins;
        uint old;
        InterlockedAdd(bins[t], gBins[t], old);
    }
}

groupshared float gCount[256];

[shader("compute")]
[numthreads(256, 1, 1)]
void resolve(uint3 gtid : SV_GroupThreadID)
{
    uint t = gtid.x;
    RWStructuredBuffer<uint> bins = p.bins;
    gCount[t] = t == 0 ? 0.0 : float(bins[t]);
    bins[t] = 0;
    GroupMemoryBarrierWithGroupSync();
    if (t != 0)
        return;
    float total = 0.0;
    for (uint b = 1; b < 256; b++)
        total += gCount[b];
    float4 st = p.state[0];
    float prev = p.reset != 0 || st.x <= 0.0 ? 1.0 : st.x;
    if (total < 1.0)
    {
        // Nothing measurable (black image): keep the exposure.
        p.state[0] = float4(prev, st.y, st.z, prev);
        return;
    }
    float low = total * p.lowPercent;
    float high = total * p.highPercent;
    float cumulative = 0.0;
    float sumLog = 0.0;
    float sumWeight = 0.0;
    for (uint b = 1; b < 256; b++)
    {
        float c = gCount[b];
        float inside = max(0.0, min(cumulative + c, high) - max(cumulative, low));
        sumLog += inside * (p.minLog + (float(b - 1) + 0.5) / 255.0 * p.logRange);
        sumWeight += inside;
        cumulative += c;
    }
    float avg = exp2(sumLog / max(sumWeight, 1.0e-4));          // average luminance in the exposed (previous) space
    float target = clamp(prev * p.key / avg, p.minExposure, p.maxExposure);
    float k = p.reset != 0 ? 1.0 : 1.0 - exp(-p.deltaTime * p.speed);
    // Adapt in log space so brightening and darkening are symmetric.
    float e = exp2(lerp(log2(prev), log2(target), k));
    p.state[0] = float4(e, avg, target, prev);
}
