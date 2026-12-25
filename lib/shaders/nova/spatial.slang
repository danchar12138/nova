// Equal-weight linear RGBA samples. First add overwrites the scratch image.
struct Params
{
    DescriptorHandle<RWTexture2D<float4>> hdr;     // linear RGBA; `show` writes the average here
    DescriptorHandle<RWTexture2D<float4>> accum;   // running sum
    uint2 size;
    uint count;                                    // samples already in the sum (accumulate), samples in the sum (show)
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
    float4 c = hdr[id.xy];
    if (!all(isfinite(c)))
        c = float4(0);
    accum[id.xy] = c + (p.count > 0 ? accum[id.xy] : float4(0));
}

[shader("compute")]
[numthreads(8, 8, 1)]
void show(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    RWTexture2D<float4> hdr = p.hdr;
    RWTexture2D<float4> accum = p.accum;
    hdr[id.xy] = accum[id.xy] / float(p.count);
}
