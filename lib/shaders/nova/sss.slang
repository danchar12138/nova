// Separable screen space subsurface scattering of the skin shading model (rasterizer and hybrid mode; the path tracers walk through the volume instead).
// The resolve pass writes, for every skin pixel, the diffuse irradiance that is meant to scatter (sss0: rgb, view distance in a; a = 0 marks a pixel that does not
// scatter) and the albedo with the mean free path (sss1: rgb = albedo, a = mean free path in metres). This pass blurs the irradiance with the diffusion profile of
// the material and adds the result to the image:
//   * the profile is the normalized diffusion profile of Christensen and Burley (2015), per colour channel with the shape parameter d = k * l / s(A), s = 1.85 - A + 7 |A - 0.8|^3
//     (A the multiple scattering albedo; red travels farther than blue), approximated by a delta and four 2D Gaussians of the widths 0.25, 0.625, 1.5625 and 3.906 d
//     (weights from a fit of the radial energy, max error 0.018 of the cumulative energy);
//   * a sum of Gaussians is exactly separable and a Gaussian of a larger width is a chain of Gaussians of smaller increments, so the passes run level after level:
//     level i blurs the result of level i - 1 horizontally and vertically (nine taps, the width of every channel from its own d), and adds weight_i times the result to `acc`;
//   * taps are rejected when the view distance differs by more than a slope of 3 plus 2 mm (silhouettes, skin in front of other skin, hair, eyes), the weights are renormalized.
// The merge entry then adds albedo * acc to the image (rasterizer) or acc, in YCoCg, to the diffuse signal the denoiser takes (hybrid).
import nova.common;
import nova.hybrid;

struct Params
{
    DescriptorHandle<Texture2D<float4>> src;        // blur: the irradiance of the previous level (rgb) and the view distance (a)
    DescriptorHandle<Texture2D<float4>> params;     // sss1: albedo (rgb), mean free path (a)
    DescriptorHandle<RWTexture2D<float4>> dst;      // blur: the result of this pass
    DescriptorHandle<RWTexture2D<float4>> acc;      // the weighted sum of the levels
    DescriptorHandle<RWTexture2D<float4>> output;   // merge: the HDR image (mode 0) or the diffuse signal (mode 1); clear: sss1
    uint2 size;
    uint mode;        // merge: 0 rasterizer, 1 hybrid
    uint level;       // blur: 1..4
    uint direction;   // blur: 0 horizontal, 1 vertical
    float focal;      // projection scale in pixels (proj[1][1] * height / 2)
    float scale;      // global scale of the profile width (renderer.subsurface.scale)
    float weight0;    // weight of the unblurred irradiance, then of level 1 ... 4 (weights[level])
    float weight1;
    float weight2;
    float weight3;
    float weight4;
};
ConstantBuffer<Params> p : register(b0);

static const float kLevelSigma[5] = { 0.0, 0.25, 0.625, 1.5625, 3.90625 };

float sssShape(float a)
{
    float t = abs(a - 0.8);
    return max(1.85 - a + 7.0 * t * t * t, 0.3);
}

/// Mean free path of the diffusion: the path tracers walk a volume with mean free path `radius` and the single scattering albedo that gives the
/// multiple scattering albedo `rd` (van de Hulst, as ptSubsurfaceWalk), so the light spreads over radius / sqrt(3 (1 - a)) (Jensen's transport
/// coefficient), several times the mean free path, most of all for the red of skin.
float3 sssDiffusionLength(float3 rd, float radius)
{
    float3 r = clamp(rd, 0.02, 0.995);
    float3 q = 4.09712 + 4.20863 * r - sqrt(9.59217 + 41.6808 * r + 17.7126 * r * r);
    float3 oneMinusA = max(q * q, 1e-4);
    return radius / sqrt(3.0 * oneMinusA);
}

float levelWeight(uint level)
{
    return level == 0 ? p.weight0 : level == 1 ? p.weight1 : level == 2 ? p.weight2 : level == 3 ? p.weight3 : p.weight4;
}

/// Clears the two targets the resolve pass fills (sss0 through `acc`, sss1 through `output`).
[shader("compute")]
[numthreads(8, 8, 1)]
void clear(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    p.acc[id.xy] = float4(0, 0, 0, 0);
    p.output[id.xy] = float4(0, 0, 0, 0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void blur(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    int2 pixel = int2(id.xy);
    float4 center = p.src.Load(int3(pixel, 0));
    if (center.a <= 0.0)
    {
        p.dst[id.xy] = float4(0, 0, 0, 0);
        return;
    }
    float z = center.a;
    float4 prm = p.params.Load(int3(pixel, 0));
    float3 albedo = saturate(prm.rgb);
    float3 shape = float3(sssShape(albedo.x), sssShape(albedo.y), sssShape(albedo.z));
    float3 d = p.scale * prm.a / shape;                       // metres
    float s1 = kLevelSigma[p.level], s0 = kLevelSigma[p.level - 1];
    float3 sigmaWorld = d * sqrt(max(s1 * s1 - s0 * s0, 0.0));   // increment of the chain
    float3 sigmaPx = sigmaWorld * p.focal / z;
    int2 axis = p.direction == 0 ? int2(1, 0) : int2(0, 1);
    float3 sum = float3(0, 0, 0);
    float3 wsum = float3(0, 0, 0);
    for (int tap = -4; tap <= 4; tap++)
    {
        float g = exp(-0.5 * float(tap * tap) * 0.64);          // the taps lie 0.8 sigma apart
        [unroll]
        for (int c = 0; c < 3; c++)
        {
            float offsetPx = float(tap) * 0.8 * sigmaPx[c];
            int2 q = clamp(pixel + axis * int(round(offsetPx)), int2(0, 0), int2(p.size) - 1);
            float4 v = p.src.Load(int3(q, 0));
            float tolerance = 0.002 + 3.0 * abs(offsetPx) * z / p.focal;
            float ok = (v.a > 0.0 && abs(v.a - z) <= tolerance) ? 1.0 : 0.0;
            if (tap == 0)
                ok = 1.0;
            sum[c] += g * ok * v[c];
            wsum[c] += g * ok;
        }
    }
    float3 result = sum / max(wsum, 1e-4);
    p.dst[id.xy] = float4(result, z);
    if (p.direction == 1)
    {
        // The vertical pass finishes a level and adds it to the sum (`start` put the unblurred irradiance there).
        p.acc[id.xy] = float4(p.acc[id.xy].rgb + levelWeight(p.level) * result, 1);
    }
}

/// Level 0 of the sum: the unblurred irradiance, weight0 (run once, before the first level; reads sss0 through `src`).
[shader("compute")]
[numthreads(8, 8, 1)]
void start(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    float4 e = p.src.Load(int3(int2(id.xy), 0));
    p.acc[id.xy] = e.a > 0.0 ? float4(p.weight0 * e.rgb, 1) : float4(0, 0, 0, 0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void merge(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    float4 prm = p.params.Load(int3(int2(id.xy), 0));
    if (prm.a <= 0.0)
        return;
    float3 scattered = p.acc[id.xy].rgb;
    float4 o = p.output[id.xy];
    if (p.mode == 0)
        p.output[id.xy] = float4(o.rgb + saturate(prm.rgb) * scattered, o.a);
    else
        p.output[id.xy] = float4(o.rgb + nrdLinearToYCoCg(scattered), o.a);
}
