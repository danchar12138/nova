// GTAO step 3: depth aware 5x5 blur of the noisy occlusion (the slice noise changes every frame; TAA removes what is left).
import nova.common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<Texture2D<float>> viewDepth;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> src = p.input;
    Texture2D<float> depth = p.viewDepth;
    RWTexture2D<float4> output = p.output;
    int2 c = int2(id.xy);
    float dc = depth.Load(int3(c, 0));
    float4 center = src.Load(int3(c, 0));
    if (dc <= 0.0)
    {
        output[id.xy] = center;
        return;
    }
    float4 sum = center;
    float wsum = 1.0;
    for (int y = -2; y <= 2; y++)
    {
        for (int x = -2; x <= 2; x++)
        {
            if (x == 0 && y == 0)
                continue;
            int2 q = clamp(c + int2(x, y), int2(0, 0), int2(p.size) - 1);
            float dq = depth.Load(int3(q, 0));
            float w = dq > 0.0 ? exp(-abs(dq - dc) / (0.05 * dc + 0.02)) * exp(-float(x * x + y * y) * 0.15) : 0.0;
            sum += src.Load(int3(q, 0)) * w;
            wsum += w;
        }
    }
    float4 r = sum / wsum;
    r.yzw = dot(r.yzw, r.yzw) > 1e-10 ? normalize(r.yzw) : center.yzw;
    output[id.xy] = r;
}
