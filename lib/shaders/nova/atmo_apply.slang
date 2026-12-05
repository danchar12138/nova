// Applies the aerial perspective volume to the opaque scene: color = color * transmittance + inscattered light (exposed like the scene).
import nova.common;
import nova.atmosphere;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<Texture2D<float>> linearDepth;   // distance along the view axis, meters; 0 = sky
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<Texture3D<float4>> scatter;
    DescriptorHandle<Texture3D<float4>> trans;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<SamplerState> samp;
    float2 focal;
    float kmPerMeter;   // aerial perspective distance scale
    float maxKm;        // distance of the last slice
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
    Texture2D<float> depthTex = p.linearDepth;
    float d = depthTex.Load(int3(id.xy, 0));
    if (d > 0.0)
    {
        FrameData f = p.frame[0];
        float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;
        float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
        float tKm = d * length(viewRayForUv(uv, p.focal)) * p.kmPerMeter;
        float w = sqrt(saturate(tKm / p.maxKm));
        float w0 = 0.5 / float(kAerialSize);
        float fade = saturate(w / w0);
        Texture3D<float4> scatterTex = p.scatter;
        Texture3D<float4> transTex = p.trans;
        float3 coord = float3(uv, max(w, w0));
        float3 inscatter = scatterTex.SampleLevel(p.samp, coord, 0).rgb * fade;
        float3 t = lerp(float3(1, 1, 1), transTex.SampleLevel(p.samp, coord, 0).rgb, fade);
        color.rgb = color.rgb * t + inscatter * exposure;
    }
    p.output[id.xy] = color;
}
