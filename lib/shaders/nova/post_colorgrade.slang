// Color grading on linear HDR, before tone mapping: exposure, contrast about mid grey (luminance based, keeps hue), saturation, then a 3D LUT.
//
// The LUT works on a log "shaper" so one small table covers a wide HDR range: u = (log2(x / 0.18) + 10) / 16.5 maps -10 .. +6.5 stops
// around mid grey to 0 .. 1. The 3D table (N^3, red fastest as in .cube files) is stored as a strip of N slices of N x N texels
// (x = blue * N + red, y = green) and holds the shaper encoded result, so an identity LUT leaves the image unchanged. Values brighter than the
// top of the shaper keep their extra brightness by scaling the result, so highlights are not clipped.
import nova.post_common;

static const float kShaperMinEv = -10.0;
static const float kShaperRange = 16.5;       // -10 .. +6.5 stops
static const float kMidGrey = 0.18;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<Texture2D<float4>> lut;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> linearClamp;
    uint2 size;
    float lutSize;        // N
    float lutIntensity;   // 0 = LUT bypassed, 1 = fully applied
    float exposure;       // multiplier (2^EV)
    float contrast;
    float saturation;
    uint hasLut;
};
ConstantBuffer<Params> p : register(b0);

float3 lutLookup(float3 s)
{
    Texture2D<float4> lut = p.lut;
    SamplerState smp = p.linearClamp;
    float n = p.lutSize;
    float3 pos = saturate(s) * (n - 1.0);
    float b0 = floor(pos.z);
    float b1 = min(b0 + 1.0, n - 1.0);
    float fb = pos.z - b0;
    float2 inSlice = float2(pos.x + 0.5, pos.y + 0.5);
    float2 uv0 = float2((b0 * n + inSlice.x) / (n * n), inSlice.y / n);
    float2 uv1 = float2((b1 * n + inSlice.x) / (n * n), inSlice.y / n);
    return lerp(lut.SampleLevel(smp, uv0, 0).rgb, lut.SampleLevel(smp, uv1, 0).rgb, fb);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> input = p.input;
    float4 px = input.Load(int3(id.xy, 0));
    float3 c = max(postSanitize(px.rgb) * p.exposure, 0.0);
    float l = postLuma(c);
    if (p.contrast != 1.0)
        c *= pow(max(l, 1.0e-5) / kMidGrey, p.contrast - 1.0);
    l = postLuma(c);
    c = lerp(float3(l, l, l), c, p.saturation);
    c = max(c, 0.0);
    if (p.hasLut != 0 && p.lutIntensity > 0.0)
    {
        static const float top = kMidGrey * 90.5096679919;    // 0.18 * 2^6.5
        static const float bottom = kMidGrey * 0.0009765625;  // 0.18 * 2^-10
        float peak = max(c.r, max(c.g, c.b));
        float over = max(peak / top, 1.0);
        float3 cc = c / over;
        float3 s = (log2(max(cc, 1.0e-8) / kMidGrey) - kShaperMinEv) / kShaperRange;
        float3 graded = kMidGrey * exp2(lutLookup(s) * kShaperRange + kShaperMinEv);
        // Below the bottom of the shaper the result fades to black instead of stopping at the bottom value.
        graded *= saturate(cc / bottom);
        c = lerp(c, graded * over, p.lutIntensity);
    }
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(c, px.a);
}
