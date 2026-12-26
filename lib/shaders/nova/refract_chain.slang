// nova/refract_chain: builds the chain of blurred copies of the opaque scene color that refractive materials sample
// (level 0 is a copy, every following level is a 4x4 tent of the previous one at half the size).
import nova.common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> linearClamp;
    uint2 size;      // size of the output level
    uint copy;       // 1: copy the source texel by texel
    uint exposureOffset; // optional byte offset for capturing the exact multiplier alongside an exposed copy
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<RWByteAddressBuffer> metadata;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    if (p.copy != 0)
    {
        p.output[id.xy] = p.source.Load(int3(id.xy, 0));
        if (p.exposureOffset != 0 && all(id.xy == 0))
            p.metadata.Store(p.exposureOffset, asuint(sceneExposure(p.frame[0], p.exposureState)));
        return;
    }
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float2 texel = 1.0 / float2(p.size);
    // Four bilinear taps one output texel apart cover 4x4 source texels with a tent weight.
    float4 c = p.source.SampleLevel(p.linearClamp, uv + texel * float2(-0.5, -0.5), 0)
             + p.source.SampleLevel(p.linearClamp, uv + texel * float2(0.5, -0.5), 0)
             + p.source.SampleLevel(p.linearClamp, uv + texel * float2(-0.5, 0.5), 0)
             + p.source.SampleLevel(p.linearClamp, uv + texel * float2(0.5, 0.5), 0);
    p.output[id.xy] = min(c * 0.25, float4(60000, 60000, 60000, 1));
}
