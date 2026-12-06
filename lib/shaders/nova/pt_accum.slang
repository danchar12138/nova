// Real-time path tracer, static accumulation (mode=pt): while nothing changes, the noisy frames the resolve pass writes are summed up; once enough
// are there the average replaces the denoised image, and the image converges to what the reference path tracer renders (same nova/ptcore).
struct Params
{
    DescriptorHandle<RWTexture2D<float4>> hdr;     // the frame (rgb, exposed radiance); `show` writes the average here
    DescriptorHandle<RWTexture2D<float4>> accum;   // running sum
    uint2 size;
    uint count;                                    // frames already in the sum (accumulate), frames in the sum (show)
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void accumulate(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    RWTexture2D<float4> hdr = p.hdr;
    RWTexture2D<float4> accum = p.accum;
    float3 c = hdr[id.xy].rgb;
    if (!all(isfinite(c)))
        c = float3(0, 0, 0);
    accum[id.xy] = float4(c + (p.count > 0 ? accum[id.xy].rgb : float3(0, 0, 0)), 1.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void show(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    RWTexture2D<float4> hdr = p.hdr;
    RWTexture2D<float4> accum = p.accum;
    hdr[id.xy] = float4(accum[id.xy].rgb / float(max(p.count, 1u)), 1.0);
}
