// Preserve exposure and reverse depth with the color they describe. No second full-size history.
import nova.common;
struct Params
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<Texture2D<float>> depth;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<RWByteAddressBuffer> metadata;
    uint exposureOffset;
    float exposure; // negative means read the frame and meter
    uint withDepth;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    float z = -1;
    if (p.withDepth != 0) z = sqrt(p.depth.Load(int3(id.xy, 0)));
    p.output[id.xy] = float4(p.source.Load(int3(id.xy, 0)).rgb, z);
    if (all(id.xy == 0))
    {
        float scale = p.exposure;
        if (scale < 0) scale = sceneExposure(p.frame[0], p.exposureState);
        p.metadata.Store(p.exposureOffset, asuint(scale));
    }
}
