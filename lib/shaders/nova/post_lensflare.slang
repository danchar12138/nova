// Screen space lens flare (ghosts and halo, after John Chapman's "Pseudo Lens Flare"). Entry points:
//   extract:   quarter resolution copy of the image where only radiance above `threshold` is kept (8x8 footprint through 16 bilinear taps).
//   flare:     ghosts (copies of the bright areas mirrored through the image center, with chromatic dispersion) and a halo ring.
//   composite: adds the flare, `intensity` times, to the scene.
import nova.post_common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;     // extract: the scene; flare: the extracted image; composite: the flare
    DescriptorHandle<Texture2D<float4>> other;     // composite: the scene
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> linearClamp;
    uint2 size;          // output size
    float2 texel;        // size of one texel of `input` in uv
    float threshold;
    float intensity;
    float dispersal;     // spacing of the ghosts, fraction of the distance to the center
    float haloWidth;     // radius of the halo ring, fraction of the image height
    float chromatic;     // color separation of the ghosts, fraction of the image width
    int ghosts;
    float3 tint;
    float haloIntensity;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void extract(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> input = p.input;
    SamplerState smp = p.linearClamp;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float3 c = float3(0.0, 0.0, 0.0);
    // 4x4 bilinear taps (an 8x8 pixel footprint): a soft, slightly enlarged copy of the bright areas, so ghosts are discs, not points.
    // Each bright sample is thresholded on its own before averaging so a small, very bright point survives the downsample.
    for (int j = 0; j < 4; j++)
    {
        for (int i = 0; i < 4; i++)
        {
            float3 s = postSanitize(input.SampleLevel(smp, uv + p.texel * (float2(i, j) * 2.0 - 3.0), 0).rgb);
            float l = postLuma(s);
            c += s * (max(l - p.threshold, 0.0) / max(l, 1.0e-4));
        }
    }
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(c / 16.0, 1.0);
}

float3 sampleBright(float2 uv, float2 dir)
{
    Texture2D<float4> input = p.input;
    SamplerState smp = p.linearClamp;
    // Chromatic dispersion: red, green and blue lie at slightly different distances along `dir`.
    float2 d = dir * p.chromatic;
    return float3(input.SampleLevel(smp, uv + d, 0).r, input.SampleLevel(smp, uv, 0).g, input.SampleLevel(smp, uv - d, 0).b);
}

// 1 at the image center, 0 at (and beyond) the edge: ghosts and the halo fade out toward the border.
float edgeFade(float2 uv)
{
    float2 d = abs(uv - 0.5) * 2.0;
    float r = saturate(1.0 - max(d.x, d.y));
    return r * r * (3.0 - 2.0 * r);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void flare(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float aspect = float(p.size.x) / float(p.size.y);
    float2 flipped = 1.0 - uv;                         // ghosts mirror the image through its center
    float2 toCenter = float2(0.5, 0.5) - flipped;
    float2 ghostVec = toCenter * p.dispersal;
    float3 sum = float3(0.0, 0.0, 0.0);
    for (int i = 0; i < p.ghosts; i++)
    {
        float2 suv = flipped + ghostVec * float(i);
        if (any(suv < 0.0) || any(suv > 1.0))
            continue;
        // Later ghosts are fainter and tinted by a gradient along the sequence.
        float fade = edgeFade(suv);
        float3 hue = lerp(float3(1.0, 1.0, 1.0), p.tint, float(i) / max(1.0, float(p.ghosts - 1)));
        sum += sampleBright(suv, normalize(toCenter + 1.0e-5)) * fade * fade * hue / (1.0 + 0.5 * float(i));
    }
    // Halo: a ring of radius haloWidth around the center that samples the image the same way, brightest where the ghost direction
    // points outward.
    float2 dirN = normalize(toCenter + 1.0e-5);
    float2 haloVec = dirN * float2(p.haloWidth / aspect, p.haloWidth);
    float2 huv = flipped + haloVec;
    if (all(huv >= 0.0) && all(huv <= 1.0))
        sum += sampleBright(huv, dirN) * edgeFade(huv) * p.haloIntensity;
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(sum, 1.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void composite(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> scene = p.other;
    Texture2D<float4> flareTex = p.input;
    SamplerState smp = p.linearClamp;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float4 c = scene.Load(int3(id.xy, 0));
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(c.rgb + flareTex.SampleLevel(smp, uv, 0).rgb * p.intensity, c.a);
}
