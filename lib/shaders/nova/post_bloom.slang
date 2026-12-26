// Energy conserving bloom (dual filter pyramid). Entry points:
//   down:      13-tap downsample (Jimenez, "Next Generation Post Processing in Call of Duty: Advanced Warfare"); the first level can
//              also subtract a threshold.
//   up:        3x3 tent upsample of the smaller level mixed with the same-size down level: level = lerp(down, tent(smaller), scatter).
//              Each step is a convex mix, so the pyramid redistributes light without creating or removing any.
//   composite: scene = lerp(scene, tent(level 0), intensity): `intensity` is the fraction of the light that is scattered.
import nova.post_common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;     // down: the larger level; up / composite: the smaller (blurrier) level
    DescriptorHandle<Texture2D<float4>> other;     // up: the down level of the output's size; composite: the scene
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> linearClamp;
    uint2 size;          // output size
    float2 texel;        // size of one texel of `input`, in uv
    float scatter;       // up: weight of the blurrier level
    float intensity;     // composite
    float threshold;     // down (first level): radiance below this does not bloom
    uint firstLevel;     // down: 1 for the first level
};
ConstantBuffer<Params> p : register(b0);

float3 fetch(float2 uv)
{
    Texture2D<float4> input = p.input;
    SamplerState smp = p.linearClamp;
    float3 c = postSanitize(input.SampleLevel(smp, uv, 0).rgb);
    if (p.firstLevel != 0 && p.threshold > 0.0)
    {
        float l = postLuma(c);
        c *= max(l - p.threshold, 0.0) / max(l, 1.0e-4);
    }
    return c;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void down(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float2 t = p.texel;
    float3 a = fetch(uv + t * float2(-2, -2));
    float3 b = fetch(uv + t * float2(0, -2));
    float3 c = fetch(uv + t * float2(2, -2));
    float3 d = fetch(uv + t * float2(-2, 0));
    float3 e = fetch(uv);
    float3 f = fetch(uv + t * float2(2, 0));
    float3 g = fetch(uv + t * float2(-2, 2));
    float3 h = fetch(uv + t * float2(0, 2));
    float3 i = fetch(uv + t * float2(2, 2));
    float3 j = fetch(uv + t * float2(-1, -1));
    float3 k = fetch(uv + t * float2(1, -1));
    float3 l = fetch(uv + t * float2(-1, 1));
    float3 m = fetch(uv + t * float2(1, 1));
    float3 r = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(r, 1.0);
}

// 3x3 tent filter (1 2 1 / 2 4 2 / 1 2 1) of `input` around uv.
float3 tent(float2 uv)
{
    Texture2D<float4> input = p.input;
    SamplerState smp = p.linearClamp;
    float2 t = p.texel;
    float3 s = input.SampleLevel(smp, uv + t * float2(-1, -1), 0).rgb
             + input.SampleLevel(smp, uv + t * float2(1, -1), 0).rgb * 1.0
             + input.SampleLevel(smp, uv + t * float2(-1, 1), 0).rgb
             + input.SampleLevel(smp, uv + t * float2(1, 1), 0).rgb;
    s += 2.0 * (input.SampleLevel(smp, uv + t * float2(0, -1), 0).rgb + input.SampleLevel(smp, uv + t * float2(-1, 0), 0).rgb
              + input.SampleLevel(smp, uv + t * float2(1, 0), 0).rgb + input.SampleLevel(smp, uv + t * float2(0, 1), 0).rgb);
    s += 4.0 * input.SampleLevel(smp, uv, 0).rgb;
    return s / 16.0;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void up(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    Texture2D<float4> other = p.other;
    float3 lower = other.Load(int3(id.xy, 0)).rgb;
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(lerp(lower, tent(uv), p.scatter), 1.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void composite(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    Texture2D<float4> scene = p.other;
    float4 c = scene.Load(int3(id.xy, 0));
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(lerp(c.rgb, tent(uv), p.intensity), c.a);
}
