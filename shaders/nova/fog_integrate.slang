// Volumetric fog, step 2: integrates the froxel volume along each view ray front to back. Output texel (x, y, k) holds the light scattered
// toward the camera between the camera and the far side of slice k (rgb, before exposure) and the transmittance over that distance (a).
import nova.common;
import nova.mediumintegral;
import nova.fogdata;

struct Params
{
    float2 interval;
    float2 focal;
    float4 projection;
    uint3 grid;
    DescriptorHandle<Texture3D<float4>> volume;
    DescriptorHandle<RWTexture3D<float4>> output;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    FogParams fp = (FogParams)0;
    fp.range.xy = p.interval;
    fp.view.xy = p.focal;
    fp.projection = p.projection;
    uint3 size = p.grid;
    if (id.x >= size.x || id.y >= size.y)
        return;
    Texture3D<float4> volume = p.volume;
    RWTexture3D<float4> output = p.output;
    float2 uv = (float2(id.xy) + 0.5) / float2(size.xy);
    float rayLength = length(fogViewRay(uv, fp));
    float3 light = float3(0, 0, 0);
    float opticalDepth = 0.0;
    float transmittance = 1.0;
    float zPrev = fogSliceDepth(fp, 0.0);
    for (uint k = 0; k < size.z; k++)
    {
        float zNext = fogSliceDepth(fp, float(k + 1) / float(size.z));
#ifdef NOVA_FOG_ORTHOGRAPHIC
        float dist = max(0.0, zNext - max(zPrev, fp.projection.w));
#else
        float dist = (zNext - zPrev) * rayLength;
#endif
        zPrev = zNext;
        float4 s = volume.Load(int4(id.x, id.y, k, 0));
        light += transmittance * s.rgb * mediumSegmentIntegral(s.a, dist);
        opticalDepth += s.a * dist;
        transmittance = exp(-opticalDepth);
        output[uint3(id.xy, k)] = float4(light, transmittance);
    }
}
