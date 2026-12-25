// GTAO step 1: the depth buffer (reversed z) as distance along the view axis, in meters (0 = nothing drawn).
import nova.common;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<Texture2D<float4>> depth;
    DescriptorHandle<RWTexture2D<float>> output;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    FrameData f = p.frame[0];
    Texture2D<float4> depthTex = p.depth;
    float d = depthTex.Load(int3(id.xy, 0)).r;
    RWTexture2D<float> output = p.output;
    if (d <= 0.0)
    {
        output[id.xy] = 0.0;
        return;
    }
    // Solve clip.z / clip.w directly for axial depth. Reconstructing world coordinates
    // and subtracting camera translation loses precision far from the scene origin.
    if (all(f.proj[2].xy == 0.0) && all(f.proj[3].xy == 0.0))
    {
        output[id.xy] = (f.proj[2][3] - d * f.proj[3][3]) / (f.proj[2][2] - d * f.proj[3][2]);
        return;
    }
    // Oblique clipping can couple depth to both pixel coordinates.
    float2 ndc = (float2(id.xy) + 0.5) * f.screen.zw * float2(2, -2) + float2(-1, 1);
    float4 w = mul(f.invViewProj, float4(ndc, d, 1.0));
    float3 world = w.xyz / w.w;
    output[id.xy] = -mul(f.view, float4(world, 1.0)).z;
}
