// Hybrid renderer, after the denoiser: radiance = denoised diffuse * diffuse factor + denoised specular * specular factor + emission,
// written over the noisy image the resolve pass left in the HDR target. Pixels the denoiser skipped (sky, unlit, debug views) keep what the resolve wrote.
import nova.common;
import nova.hybrid;

struct Params
{
    DescriptorHandle<Texture2D<float4>> diffuse;
    DescriptorHandle<Texture2D<float4>> specular;
    DescriptorHandle<Texture2D<float4>> diffuseFactor;
    DescriptorHandle<Texture2D<float4>> specularFactor;
    DescriptorHandle<Texture2D<float4>> emission;
    DescriptorHandle<Texture2D<float4>> viewZ;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    uint applyExposure;
    uint sigma;
    DescriptorHandle<Texture2D<float4>> sun;
    DescriptorHandle<Texture2D<float4>> shadow;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    if (p.viewZ.Load(int3(id.xy, 0)).x > 1e29)
        return;
    float3 d = nrdYCoCgToLinear(p.diffuse.Load(int3(id.xy, 0)).xyz) * p.diffuseFactor.Load(int3(id.xy, 0)).rgb;
    float3 s = nrdYCoCgToLinear(p.specular.Load(int3(id.xy, 0)).xyz) * p.specularFactor.Load(int3(id.xy, 0)).rgb;
    float exposure = p.applyExposure != 0 ? sceneExposure(p.frame[0], p.exposureState) : 1.0;
    float3 direct = 0;
    if (p.sigma != 0)
    {
        float visibility = p.shadow.Load(int3(id.xy, 0)).x;
        direct = p.sun.Load(int3(id.xy, 0)).rgb * (visibility * visibility);
    }
    p.output[id.xy] = float4((d + s + direct) * exposure + p.emission.Load(int3(id.xy, 0)).rgb, 1.0);
}
