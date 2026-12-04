// Auto exposure: one thread group averages log luminance over a uniform grid of samples of the (pre-exposed) HDR image and moves
// the exposure toward key / averageLuminance with an exponential time constant. state[0].x = exposure applied by the resolve pass.
struct Params
{
    DescriptorHandle<Texture2D<float4>> hdr;
    DescriptorHandle<RWStructuredBuffer<float4>> state;
    uint2 size;
    float deltaTime;
    float key;         // target mid-grey, 0.18
    float minExposure;
    float maxExposure;
    float speed;       // 1 / seconds
    uint reset;
};
ConstantBuffer<Params> p : register(b0);

groupshared float gSum[256];
groupshared float gWeight[256];

[shader("compute")]
[numthreads(16, 16, 1)]
void main(uint3 gtid : SV_GroupThreadID)
{
    uint t = gtid.y * 16 + gtid.x;
    float sum = 0.0;
    float weight = 0.0;
    // Each thread covers an 8x8 lattice of samples inside its cell of the 16x16 grid.
    float2 cell = float2(p.size) / 16.0;
    for (uint j = 0; j < 8; j++)
    {
        for (uint i = 0; i < 8; i++)
        {
            float2 uv = (float2(gtid.xy) + (float2(i, j) + 0.5) / 8.0) / 16.0;
            int2 px = int2(min(uv * float2(p.size), float2(p.size) - 1.0));
            float3 c = p.hdr.Load(int3(px, 0)).rgb;
            float lum = dot(c, float3(0.2126, 0.7152, 0.0722));
            // Centre-weighted: the middle of the frame matters more than its edges.
            float2 d = uv * 2.0 - 1.0;
            float w = 1.0 - 0.5 * saturate(dot(d, d));
            sum += log2(max(lum, 1e-4)) * w;
            weight += w;
        }
    }
    gSum[t] = sum;
    gWeight[t] = weight;
    GroupMemoryBarrierWithGroupSync();
    for (uint s = 128; s > 0; s >>= 1)
    {
        if (t < s)
        {
            gSum[t] += gSum[t + s];
            gWeight[t] += gWeight[t + s];
        }
        GroupMemoryBarrierWithGroupSync();
    }
    if (t == 0)
    {
        float4 st = p.state[0];
        float prev = p.reset != 0 || st.x <= 0.0 ? 1.0 : st.x;
        float avg = exp2(gSum[0] / max(gWeight[0], 1e-4));       // average luminance in the exposed (previous) space
        float target = clamp(prev * p.key / avg, p.minExposure, p.maxExposure);
        float k = p.reset != 0 ? 1.0 : 1.0 - exp(-p.deltaTime * p.speed);
        // Adapt in log space so brightening and darkening are symmetric.
        float e = exp2(lerp(log2(prev), log2(target), k));
        p.state[0] = float4(e, avg, target, 0);
    }
}
