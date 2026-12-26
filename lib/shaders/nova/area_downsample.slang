// Area-weighted box reduction of mip zero. Edges use integer coordinates in units
// of 1/outputSize of a source texel. Exact bounds even for non-integral ratios.
import nova.common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 sourceSize;
    uint2 outputSize;
    uint unpackBytes;
    uint packBytes;
    uint srgb;
    uint straight;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.outputSize)) return;
    uint2 lo = id.xy * p.sourceSize;
    uint2 hi = lo + p.sourceSize;
    uint2 begin = lo / p.outputSize;
    uint2 end = (hi - 1u) / p.outputSize + 1u;
    float4 sum = 0.0;
    for (uint y = begin.y; y < end.y; ++y)
    {
        uint wy = min(hi.y, (y + 1u) * p.outputSize.y) - max(lo.y, y * p.outputSize.y);
        for (uint x = begin.x; x < end.x; ++x)
        {
            uint wx = min(hi.x, (x + 1u) * p.outputSize.x) - max(lo.x, x * p.outputSize.x);
            float4 sampleValue = p.source[uint2(x, y)];
            // Preserve byte-domain accumulation for raw data. Color filtering instead uses normalized values.
            if (p.srgb != 0) sampleValue.rgb = srgbToLinear(sampleValue.rgb);
            if (p.straight != 0) sampleValue.rgb *= sampleValue.a;
            if (p.unpackBytes != 0 && p.srgb == 0 && p.straight == 0) sampleValue = round(sampleValue * 255.0);
            sum += sampleValue * float(wx * wy);
        }
    }
    float4 value = sum / float(p.sourceSize.x * p.sourceSize.y);
    if (p.straight != 0)
    {
        if (value.a > 0.0) value.rgb /= value.a;
        else value.rgb = float3(0.0);
    }
    if (p.srgb != 0) value.rgb = linearToSrgb(value.rgb);
    bool byteDomain = p.unpackBytes != 0 && p.srgb == 0 && p.straight == 0;
    // Quantize explicitly before a UNORM store; float targets keep their full range.
    if (p.packBytes != 0)
    {
        if (!byteDomain) value *= 255.0;
        value = round(clamp(value, 0.0, 255.0)) / 255.0;
    }
    else if (byteDomain) value /= 255.0;
    p.output[id.xy] = value;
}
