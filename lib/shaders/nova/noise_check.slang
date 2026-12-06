// GPU side of the noise consistency check (lib/nova/procgen/gpucheck.ts): evaluates the noise functions at the given points.
import nova.noise;

struct Params
{
    DescriptorHandle<StructuredBuffer<float4>> points;     // xyz
    DescriptorHandle<RWStructuredBuffer<float4>> results;  // two float4 per point: (value, perlin, fbm, ridged), (worley f1, f2, 0, 0)
    uint count;
    uint seed;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count)
        return;
    StructuredBuffer<float4> pts = p.points;
    RWStructuredBuffer<float4> res = p.results;
    float3 q = pts[id.x].xyz;
    res[id.x * 2] = float4(noiseValue3(q, p.seed), noisePerlin3(q, p.seed), noiseFbm3(q, p.seed, 5, 2.0, 0.5), noiseRidged3(q, p.seed, 5, 2.0, 0.5));
    float2 w = noiseWorley3(q, p.seed);
    res[id.x * 2 + 1] = float4(w.x, w.y, 0.0, 0.0);
}
