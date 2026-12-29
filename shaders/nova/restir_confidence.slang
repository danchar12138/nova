// REBLUR samples confidence at previous-frame UVs. Use the previous receiver even
// when the camera moved. This estimates incident light change before visibility.
import nova.restirdata;
import nova.pbr;
struct Params
{
    DescriptorHandle<Texture2D<uint4>> previous;
    DescriptorHandle<StructuredBuffer<float4>> edits;
    DescriptorHandle<RWTexture2D<float>> output;
    uint2 size;
    uint count;
};
ConstantBuffer<Params> p : register(b0);

float3 incident(float3 position, float3 normal, float4 light, float3 intensity)
{
    float3 delta = light.xyz - position;
    float d2 = max(dot(delta, delta), 1e-4);
    float cosine = saturate(dot(normal, delta) * rsqrt(d2));
    return intensity * (cosine * rangeWindow(sqrt(d2), light.w) / d2);
}

[shader("compute")]
[numthreads(8,8,1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    uint4 prior = p.previous.Load(int3(id.xy,0));
    float trust = 1.0;
    Geom g = rsUnpackGeom(prior);
    if (g.valid)
    {
        for (uint i = 0; i < p.count; ++i)
        {
            uint j = i * 4;
            float3 a = incident(g.position, g.normal, p.edits[j], p.edits[j+1].rgb);
            float3 b = incident(g.position, g.normal, p.edits[j+2], p.edits[j+3].rgb);
            float3 peak = max(a,b);
            float change = length(a-b) / max(length(peak), 1e-6);
            trust = min(trust, saturate(1.0 - change));
        }
    }
    p.output[id.xy] = trust;
}
