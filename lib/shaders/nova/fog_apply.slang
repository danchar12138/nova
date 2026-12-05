// Volumetric fog, step 3: applies the integrated volume to the scene: color = color * transmittance + scattered light (exposed like the scene).
import nova.common;
import nova.fogdata;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<FogParams>> fog;
    DescriptorHandle<Texture2D<float>> linearDepth;   // distance along the view axis, meters; 0 = sky
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<Texture3D<float4>> integrated;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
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
    FogParams fp = p.fog[0];
    Texture2D<float> depthTex = p.linearDepth;
    float d = depthTex.Load(int3(id.xy, 0));
    bool sky = d <= 0.0;
    if (!sky || fp.view.z > 0.5)
    {
        FrameData f = p.frame[0];
        float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;
        float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
        float w = sky ? 1.0 : saturate(fogDepthToSlice(fp, d));
        float slices = fp.size.z;
        float4 fogSample;
        Texture3D<float4> volume = p.integrated;
        if (w * slices < 1.0)
        {
            // Between the camera and the middle of the first slice: fade from "no fog".
            fogSample = lerp(float4(0, 0, 0, 1), volume.SampleLevel(p.samp, float3(uv, 0.5 / slices), 0), w * slices);
        }
        else
        {
            // Texel k holds the value at the far side of slice k, whose depth coordinate is (k + 1) / slices.
            fogSample = volume.SampleLevel(p.samp, float3(uv, w - 0.5 / slices), 0);
        }
        color.rgb = color.rgb * fogSample.a + fogSample.rgb * exposure;
    }
    p.output[id.xy] = color;
}
