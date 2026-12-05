// Lateral chromatic aberration: the image is sampled at several wavelengths whose magnification differs slightly. The shift grows
// linearly with the distance from the center (zero in the middle, `strength` pixels at the left and right edge); red is magnified
// and blue shrunk. The spectrum is integrated with `taps` samples, so strong shifts give a smooth rainbow fringe, not three copies.
import nova.post_common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> linearClamp;
    uint2 size;
    float strength;   // pixels at the horizontal edge
    int taps;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> input = p.input;
    SamplerState smp = p.linearClamp;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float2 shift = (uv - 0.5) * 2.0 * p.strength / float2(p.size);
    float3 sum = float3(0.0, 0.0, 0.0);
    float3 weightSum = float3(0.0, 0.0, 0.0);
    for (int k = 0; k < p.taps; k++)
    {
        float s = float(k) / float(p.taps - 1);   // 0 = blue end, 1 = red end of the spectrum
        float3 w = float3(saturate(1.0 - (1.0 - s) / 0.75), saturate(1.0 - abs(s - 0.5) / 0.5), saturate(1.0 - s / 0.75));
        float3 c = input.SampleLevel(smp, uv + shift * (s - 0.5) * 2.0, 0).rgb;
        sum += c * w;
        weightSum += w;
    }
    float alpha = input.Load(int3(id.xy, 0)).a;
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(sum / max(weightSum, 1.0e-4), alpha);
}
