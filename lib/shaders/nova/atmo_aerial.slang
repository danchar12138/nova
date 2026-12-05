// Aerial perspective volume (Hillaire 2020, section 5.4): a 32 x 32 x 32 grid in the camera frustum. Texel (x, y, k) holds the light
// scattered toward the camera along the pixel ray up to the distance of slice k, and the transmittance over that distance.
import nova.common;
import nova.atmosphere;

struct Params
{
    DescriptorHandle<StructuredBuffer<AtmosphereData>> atm;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<RWTexture3D<float4>> scatterOut;
    DescriptorHandle<RWTexture3D<float4>> transOut;
    DescriptorHandle<Texture2D<float4>> lutT;
    DescriptorHandle<Texture2D<float4>> lutMs;
    DescriptorHandle<SamplerState> samp;
    float2 focal;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= kAerialSize || id.y >= kAerialSize)
        return;
    AtmosphereData a = p.atm[0];
    FrameData f = p.frame[0];
    AtmoLuts luts;
    luts.transmittance = p.lutT;
    luts.multiScatter = p.lutMs;
    luts.samp = p.samp;
    float2 uv = (float2(id.xy) + 0.5) / float(kAerialSize);
    float3 V = normalize(viewToWorldDir(f, viewRayForUv(uv, p.focal)));
    float3 P = float3(0, observerRadius(a, f.cameraPosition.y), 0);
    RWTexture3D<float4> scatterOut = p.scatterOut;
    RWTexture3D<float4> transOut = p.transOut;
    for (uint k = 0; k < kAerialSize; k++)
    {
        float t = aerialSliceDistance(a.radii.z, k);
        ScatterOut o = integrateScattering(luts, a, P, V, a.sun.xyz, a.sunE.rgb, t, 8, false, true, false);
        scatterOut[uint3(id.xy, k)] = float4(o.L, 1.0);
        transOut[uint3(id.xy, k)] = float4(o.T, 1.0);
    }
}
