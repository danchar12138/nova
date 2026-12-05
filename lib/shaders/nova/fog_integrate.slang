// Volumetric fog, step 2: integrates the froxel volume along each view ray front to back. Output texel (x, y, k) holds the light scattered
// toward the camera between the camera and the far side of slice k (rgb, before exposure) and the transmittance over that distance (a).
import nova.common;
import nova.fogdata;

struct Params
{
    DescriptorHandle<StructuredBuffer<FogParams>> fog;
    DescriptorHandle<Texture3D<float4>> volume;
    DescriptorHandle<RWTexture3D<float4>> output;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    FogParams fp = p.fog[0];
    uint3 size = uint3(fp.size.xyz);
    if (id.x >= size.x || id.y >= size.y)
        return;
    Texture3D<float4> volume = p.volume;
    RWTexture3D<float4> output = p.output;
    float2 uv = (float2(id.xy) + 0.5) / float2(size.xy);
    float rayLength = length(fogViewRay(uv, fp.view.xy));
    float3 light = float3(0, 0, 0);
    float transmittance = 1.0;
    float zPrev = fogSliceDepth(fp, 0.0);
    for (uint k = 0; k < size.z; k++)
    {
        float zNext = fogSliceDepth(fp, float(k + 1) / float(size.z));
        float dist = (zNext - zPrev) * rayLength;
        zPrev = zNext;
        float4 s = volume.Load(int4(id.x, id.y, k, 0));
        float t = exp(-s.a * dist);
        // Integral of the scattered light over the slice with the extinction applied inside it (Hillaire 2015).
        float3 sint = s.a > 1e-7 ? (s.rgb - s.rgb * t) / s.a : s.rgb * dist;
        light += transmittance * sint;
        transmittance *= t;
        output[uint3(id.xy, k)] = float4(light, transmittance);
    }
}
