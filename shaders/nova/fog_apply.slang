// Volumetric fog, step 3: applies the integrated volume to the scene: color = color * transmittance + scattered light (exposed like the scene).
import nova.common;
import nova.fogdata;
import nova.haze;

struct Params
{
    float4 grid; // near, far, slice count, cover sky
#ifdef NOVA_FOG_FIXED_EXPOSURE
    float exposure;
#else
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
#endif
    DescriptorHandle<Texture2D<float>> linearDepth;   // distance along the view axis, meters; 0 = sky
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<Texture3D<float4>> integrated;
    DescriptorHandle<SamplerState> samp;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> inputTex = p.input;
    float4 color = inputTex.Load(int3(id.xy, 0));
    FogParams fp = (FogParams)0;
    fp.range.xy = p.grid.xy;
    Texture2D<float> depthTex = p.linearDepth;
    float d = depthTex.Load(int3(id.xy, 0));
    bool sky = d <= 0.0;
    if (!sky || p.grid.w > 0.5)
    {
#ifdef NOVA_FOG_FIXED_EXPOSURE
        float exposure = p.exposure;
#else
        float exposure = sceneExposure(p.frame[0], p.exposureState);
#endif
        float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
        float w = sky ? 1.0 : saturate(fogDepthToSlice(fp, d));
        color.rgb = fogRadiance(p.integrated, p.samp, color.rgb, uv, exposure, w, p.grid.z);
    }
    p.output[id.xy] = color;
}
