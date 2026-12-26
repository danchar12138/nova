// Linear, exposed radiance in and out. Tables are published by nova/render/haze.ts.
import nova.common;
import nova.atmosphere;

Texture3D<float4> texture3D(uint index) { return DescriptorHandle<Texture3D<float4>>(uint2(NonUniformResourceIndex(index), 0)); }

float3 aerialRadiance(Texture3D<float4> scatter, Texture3D<float4> trans, SamplerState samp,
                      float3 color, float d, float2 uv, float exposure, float4 aerial)
{
    float tKm = d * length(viewRayForUv(uv, aerial.zw)) * aerial.x;
    float w = sqrt(saturate(tKm / aerial.y));
    float w0 = 0.5 / float(kAerialSize);
    float fade = saturate(w / w0);
    float3 coord = float3(uv, max(w, w0));
    float3 inscatter = scatter.SampleLevel(samp, coord, 0).rgb * fade;
    float3 t = lerp(float3(1, 1, 1), trans.SampleLevel(samp, coord, 0).rgb, fade);
    return color * t + inscatter * exposure;
}

float3 fogRadiance(Texture3D<float4> volume, SamplerState samp, float3 color, float2 uv, float exposure, float w, float slices)
{
    // Texel k holds the value at the far side of slice k. Fade from unity before slice zero.
    float4 fog = volume.SampleLevel(samp, float3(uv, max(0.5 / slices, w - 0.5 / slices)), 0);
    fog = lerp(float4(0, 0, 0, 1), fog, saturate(w * slices));
    return color * fog.a + fog.rgb * exposure;
}

/// Axial depth in metres, zero for sky. The sky already includes atmospheric scattering.
float3 hazeRadiance(uint index, SamplerState samp, float3 color, float d, float2 uv, float exposure)
{
    if (index == kInvalid) return color;
    ByteAddressBuffer table = rawBuffer(index);
    uint scatter = table.Load(4), trans = table.Load(8);
    if (d > 0 && scatter != kInvalid && trans != kInvalid)
        color = aerialRadiance(texture3D(scatter), texture3D(trans), samp, color, d, uv, exposure, asfloat(table.Load4(32)));
    uint fogIndex = table.Load(0);
    if (fogIndex != kInvalid && (d > 0 || table.Load(12) != 0))
    {
        float3 range = asfloat(table.Load3(16));
        float w = d > 0 ? saturate(log(max(d, range.x) / range.x) / log(range.y / range.x)) : 1.0;
        color = fogRadiance(texture3D(fogIndex), samp, color, uv, exposure, w, range.z);
    }
    return color;
}
