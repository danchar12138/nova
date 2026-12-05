// Vignette. mode 0 (natural): cos^4 law of the lens, 1 / (1 + tan^2 theta)^2 for the angle theta between the pixel's view ray and the
// optical axis, mixed in by `intensity`. mode 1 (smooth): smoothstep falloff from `radius` (0 center, 1 corner) over `softness`.
import nova.post_common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    float2 focal;      // projection scale: tan(theta) = ndc / focal
    uint mode;
    float intensity;
    float radius;
    float softness;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> input = p.input;
    float4 c = input.Load(int3(id.xy, 0));
    float2 ndc = ((float2(id.xy) + 0.5) / float2(p.size)) * 2.0 - 1.0;
    float v;
    if (p.mode == 0)
    {
        float2 t = ndc / p.focal;
        float c2 = 1.0 / (1.0 + dot(t, t));       // cos^2
        v = lerp(1.0, c2 * c2, p.intensity);
    }
    else
    {
        float aspect = float(p.size.x) / float(p.size.y);
        float2 d = ndc * float2(aspect, 1.0);
        float r = length(d) / length(float2(aspect, 1.0));   // 0 center, 1 corner
        v = 1.0 - p.intensity * smoothstep(p.radius, p.radius + max(p.softness, 1.0e-3), r);
    }
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(c.rgb * v, c.a);
}
