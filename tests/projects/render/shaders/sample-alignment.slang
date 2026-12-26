// A moving red strip against blue sky. Encode only the motion of covered samples.
import nova.common;
struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<Texture2D<float4>> color;
    DescriptorHandle<Texture2D<float>> linear;
    DescriptorHandle<Texture2D<float2>> motion;
    DescriptorHandle<RWTexture2D<float4>> output;
    float2 shift;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8,8,1)]
void main(uint3 id : SV_DispatchThreadID)
{
    FrameData f = p.frame[0];
    if (any(id.xy >= uint2(f.screen.xy))) return;
    float red = p.color.Load(int3(id.xy,0)).r;
    float z = p.linear.Load(int3(id.xy,0));
    float dx = p.motion.Load(int3(id.xy,0)).x * f.screen.x;
    bool valid = all(p.shift == f.jitter.xy) && abs(z - red * 16.0) < 0.01;
    p.output[id.xy] = float4(red, valid ? 0.0 : 1.0, z > 0 ? abs(dx) : 0.0, 1.0);
}
