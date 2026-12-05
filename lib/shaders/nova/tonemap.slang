// Tone mapping and output encoding: exposed linear Rec.709 HDR -> display-referred image.
// mode 0: clamp, 1: ACES (Hill fit of RRT+ODT), 2: AgX, 3: Khronos PBR Neutral.
// output 0: SDR sRGB (written to an rgba8unorm target), 1: scRGB linear (rgba16f, 1.0 = 80 nit), 2: HDR10 PQ Rec.2020 (rgb10a2 / rgba16f).
import nova.common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    uint mode;
    uint outputMode;
    float paperWhiteNits;   // HDR: brightness of diffuse white
    uint frame;             // dither seed
    float peakNits;         // HDR: display peak brightness; highlights above diffuse white roll off toward it
};
ConstantBuffer<Params> p : register(b0);

float3 acesHill(float3 c)
{
    const float3x3 inM = float3x3(0.59719, 0.35458, 0.04823, 0.07600, 0.90834, 0.01566, 0.02840, 0.13383, 0.83777);
    const float3x3 outM = float3x3(1.60475, -0.53108, -0.07367, -0.10208, 1.10813, -0.00605, -0.00327, -0.07276, 1.07602);
    float3 v = mul(inM, c);
    float3 a = v * (v + 0.0245786) - 0.000090537;
    float3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return saturate(mul(outM, a / b));
}

float3 agxDefaultContrast(float3 x)
{
    float3 x2 = x * x;
    float3 x4 = x2 * x2;
    return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}

float3 agx(float3 c)
{
    const float3x3 agxIn = float3x3(0.842479062253094, 0.0784335999999992, 0.0792237451477643,
                                    0.0423282422610123, 0.878468636469772, 0.0791661274605434,
                                    0.0423756549057051, 0.0784336, 0.879142973793104);
    const float3x3 agxOut = float3x3(1.19687900512017, -0.0980208811401368, -0.0990297440797205,
                                     -0.0528968517574562, 1.15190312990417, -0.0989611768448433,
                                     -0.0529716355144438, -0.0980434501171241, 1.15107367264116);
    const float minEv = -12.47393;
    const float maxEv = 4.026069;
    float3 v = mul(agxIn, c);
    v = clamp(log2(max(v, 1e-10)), minEv, maxEv);
    v = (v - minEv) / (maxEv - minEv);
    v = agxDefaultContrast(v);
    v = mul(agxOut, v);
    return saturate(pow(max(v, 0.0), 2.2));
}

float3 neutral(float3 color)
{
    const float startCompression = 0.8 - 0.04;
    const float desaturation = 0.15;
    float x = min(color.r, min(color.g, color.b));
    float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
    color -= offset;
    float peak = max(color.r, max(color.g, color.b));
    if (peak < startCompression)
        return color;
    float d = 1.0 - startCompression;
    float newPeak = 1.0 - d * d / (peak + d - startCompression);
    color *= newPeak / peak;
    float g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
    return lerp(color, newPeak * float3(1, 1, 1), g);
}

float3 rec709ToRec2020(float3 c)
{
    const float3x3 m = float3x3(0.627404, 0.329283, 0.043313, 0.069097, 0.919540, 0.011362, 0.016391, 0.088013, 0.895595);
    return mul(m, c);
}

float3 pqEncode(float3 nits)
{
    const float m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
    float3 y = pow(max(nits / 10000.0, 0.0), m1);
    return pow((c1 + c2 * y) / (1.0 + c3 * y), m2);
}

float hash(uint2 q, uint seed)
{
    uint h = q.x * 1973u + q.y * 9277u + seed * 26699u;
    h = (h ^ (h >> 16)) * 0x7feb352du;
    h = (h ^ (h >> 15)) * 0x846ca68bu;
    h ^= h >> 16;
    return float(h) * (1.0 / 4294967296.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    float3 hdr = max(p.input.Load(int3(id.xy, 0)).rgb, 0.0);
    float3 mapped;
    if (p.mode == 1) mapped = acesHill(hdr);
    else if (p.mode == 2) mapped = agx(hdr);
    else if (p.mode == 3) mapped = neutral(hdr);
    else mapped = saturate(hdr);

    // HDR: keep the SDR look up to diffuse white, then let highlights extend toward the display's peak (hue preserving shoulder).
    if (p.outputMode != 0)
    {
        float headroom = max(p.peakNits / p.paperWhiteNits - 1.0, 0.0);
        float lum = dot(hdr, float3(0.2126, 0.7152, 0.0722));
        float extra = max(lum - 1.0, 0.0);
        float shoulder = headroom * (1.0 - exp(-extra / max(headroom, 1e-3)));
        mapped = min(mapped + hdr / max(lum, 1e-3) * shoulder, 1.0 + headroom);
    }

    float3 result;
    if (p.outputMode == 0)
    {
        float noise = hash(id.xy, p.frame) - 0.5;
        result = saturate(linearToSrgb(mapped) + noise / 255.0);
    }
    else if (p.outputMode == 1)
        result = mapped * (p.paperWhiteNits / 80.0);
    else
        result = pqEncode(rec709ToRec2020(mapped * p.paperWhiteNits));
    p.output[id.xy] = float4(result, 1.0);
}
