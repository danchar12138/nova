// Tone mapping and output encoding: exposed linear Rec.709 HDR -> display-referred image.
// mode 0: clamp, 1: ACES (Hill fit of RRT+ODT), 2: AgX, 3: Khronos PBR Neutral, 4: ACES 2.0 style output transform (Hellwig JMh, see aces2 below), 5: Reinhard, 6: Cineon.
// output 0: SDR sRGB (written to an rgba8unorm target), 1: scRGB linear (rgba16f, 1.0 = 80 nit), 2: HDR10 PQ Rec.2020 code values (hdr=pq: stored in an rgba16f
// canvas and blitted to the R10G10B10A2 swap chain / screenshot target).
// HDR (outputs 1 and 2) uses its own curve above the knee, see hdrExtend below; mode 0 (no tone mapping) is the scene colour unchanged.
import nova.common;
import nova.hdr;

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

// ---- ACES 2.0 output transform (mode 4) -------------------------------------------------------------------------------------------------
// Follows the structure and constants of the Academy's ACES 2.0 output transform (Hellwig & Fairchild 2022 "JMh" colour appearance model with
// the ACES viewing conditions L_A = 100, Y_b = 20, dim surround; Daniele-style tone scale with the published parameters g = 1.15, c_d = 10.013,
// w_g = 0.14, t_1 = 0.04, r_hit 128; chroma compression with the toe function and the hue dependent norm; gamut mapping to the display).
// Written from the published description, not by running the reference CTL, and compact on purpose: the reach gamut is a 72 entry table (generated
// by tools/aces2_reference.py, which is also the numpy reference of this whole function), and the display gamut boundary is found by bisection
// instead of the reference's cusp tables. SDR only: peak 100 nit, input Rec.709 linear where 1.0 is diffuse white, output Rec.709 linear in 0..1
// (1.0 = display peak). Mid grey 0.18 maps to 0.10 (10 nit) like the reference; neutral colours stay neutral; hue is preserved except inside the
// gamut compression. For the HDR outputs the SDR rendition is used up to diffuse white and the shoulder below extends it (docs/architecture/post.md).
static const float3x3 kAcesCone = float3x3(0.31033153, 0.61743835, 0.07221231, 0.15129194, 0.76473838, 0.08398343, 0.02579023, 0.13631775, 0.83809220);
static const float3x3 kAcesConeInv = float3x3(5.31386371, -4.28526469, -0.02843974, -1.05210296, 2.17986766, -0.12778783, 0.00760600, -0.22269230, 1.21484631);
static const float3x3 kAcesOpponentInv = float3x3(0.32786885, 0.32145403, 0.20527441, 0.32786885, -0.63506771, -0.18602994, 0.32786885, -0.15680684, -4.49037776);
static const float kAcesFL = 0.79370053;       // luminance level adaptation, L_A = 100
static const float kAcesNbb = 1.00030400;      // background induction, Y_b / Y_w = 0.2
static const float kAcesAw = 39.50099686;      // achromatic response of the white
static const float kAcesGamma = 1.13705602;    // surround c * z = 0.59 * (1.48 + sqrt(0.2))
static const float kAcesNc43 = 38.7000;          // 43 * N_c (N_c = 0.9)
static const float kAcesNl1 = 12.947211;        // post adaptation response of the white (kAcesAw / (3.05 * kAcesNbb))
static const float kAcesReach[72] = {
    190.29, 191.17, 192.39, 193.46, 194.62, 195.48, 164.37, 146.10, 128.97, 116.78, 108.12, 101.49, 94.81, 90.95, 88.05, 86.18, 84.03, 82.98,
    83.21, 83.71, 85.80, 87.57, 91.00, 94.57, 99.81, 105.58, 115.61, 127.89, 140.86, 151.08, 139.34, 126.46, 114.99, 106.66, 100.26, 95.72,
    91.92, 88.64, 87.24, 85.68, 85.06, 85.42, 86.67, 88.53, 91.02, 95.15, 99.39, 105.91, 113.51, 123.59, 137.61, 154.54, 179.45, 215.47,
    218.10, 206.79, 199.31, 192.43, 187.23, 182.82, 180.03, 177.98, 176.86, 176.66, 177.49, 178.69, 180.57, 182.35, 184.34, 185.88, 187.88, 189.31 };

float3 acesNl(float3 x)
{
    float3 f = pow(kAcesFL * abs(x), 0.42);
    return sign(x) * 400.0 * f / (27.13 + f);
}

float3 acesNlInv(float3 r)
{
    float3 a = min(abs(r), 399.0);
    float3 f = 27.13 * a / (400.0 - a);
    return sign(r) * pow(f, 1.0 / 0.42) / kAcesFL;
}

float3 acesToJmh(float3 rgb)
{
    float3 ra = acesNl(mul(kAcesCone, rgb));
    float A = kAcesNbb * (2.0 * ra.x + ra.y + 0.05 * ra.z);
    float a = ra.x - 12.0 / 11.0 * ra.y + ra.z / 11.0;
    float b = (ra.x + ra.y - 2.0 * ra.z) / 9.0;
    return float3(100.0 * pow(max(A, 0.0) / kAcesAw, kAcesGamma), kAcesNc43 * sqrt(a * a + b * b), atan2(b, a));
}

/// The achromatic response of the lightness J (the part of acesFromJmh that does not depend on the colourfulness: hoisted out of the gamut search).
float acesAchromatic(float J)
{
    return kAcesAw * pow(max(J, 0.0) / 100.0, 1.0 / kAcesGamma) / kAcesNbb;
}

/// acesFromJmh for the hue with cos / sin `ch`, `sh` and the achromatic response `a` of acesAchromatic.
float3 acesFromAch(float a, float ch, float sh, float M)
{
    float t = M / kAcesNc43;
    float3 ra = mul(kAcesOpponentInv, float3(a, t * ch, t * sh));
    return mul(kAcesConeInv, acesNlInv(ra));
}

float3 acesFromJmh(float3 jmh)
{
    return acesFromAch(acesAchromatic(jmh.x), cos(jmh.z), sin(jmh.z), jmh.y);
}

float acesToneScale(float y)
{
    // Daniele tone scale of ACES 2.0 for a 100 nit display: scene linear (0.18 = mid grey) -> fraction of the peak.
    float f = 1.0471038 * pow(max(y, 0.0) / (max(y, 0.0) + 0.91985825), 1.15);
    return f * f / (f + 0.04);
}

float acesToe(float x, float limit, float k1In, float k2In)
{
    if (x > limit)
        return x;
    float k2 = max(k2In, 0.001);
    float k1 = sqrt(k1In * k1In + k2 * k2);
    float k3 = (limit + k1) / (limit + k2);
    float u = k3 * x - k1;
    return 0.5 * (u + sqrt(max(u * u + 4.0 * k2 * k3 * x, 0.0)));
}

bool acesInGamut(float3 c)
{
    return min(c.x, min(c.y, c.z)) >= -1e-4 && max(c.x, max(c.y, c.z)) <= 1.0001;
}

float3 aces2(float3 rgbIn)
{
    float3 rgb = clamp(rgbIn, 0.0, 1e4);
    float3 jmh = acesToJmh(rgb);
    float J = jmh.x, M = jmh.y, h = jmh.z;
    if (J < 1e-5)
        return float3(0, 0, 0);
    // Tone scale on J: the lightness is turned into the luminance of the matching neutral, tone mapped, and turned back.
    float yIn = acesNlInv(float3(kAcesNl1 * pow(J / 100.0, 1.0 / kAcesGamma), 0, 0)).x;
    float yOut = min(acesToneScale(yIn), 1.0);
    float Jts = min(100.0 * pow(acesNl(float3(yOut, 0, 0)).x / kAcesNl1, kAcesGamma), 100.0);
    // Chroma compression: colourfulness follows the lightness change, then is squeezed toward the reach gamut limit.
    float nJ = Jts / 100.0, snJ = max(0.0, 1.0 - nJ);
    float ch = cos(h), sh = sin(h), c2 = ch * ch - sh * sh, s2 = 2.0 * ch * sh;
    float norm = 11.34072 * ch + 16.46899 * c2 + 7.88380 * (ch * c2 - sh * s2) + 14.66441 * sh - 6.37224 * s2 + 9.19364 * (sh * c2 + ch * s2) + 77.12896;
    float turn = frac(h / 6.2831853);
    float rf = turn * 72.0;
    int i0 = int(floor(rf)) % 72;
    float reach = lerp(kAcesReach[i0], kAcesReach[(i0 + 1) % 72], rf - floor(rf));
    float limit = pow(nJ, kAcesGamma) * reach / norm;
    float Mc = M * pow(Jts / J, kAcesGamma) / norm;
    Mc = limit - acesToe(limit - Mc, limit - 0.001, snJ * 1.3, sqrt(nJ * nJ + 0.005));
    Mc = acesToe(Mc, limit, nJ * 2.4, snJ) * norm;
    float limitM = limit * norm;
    // Gamut compression to Rec.709: the display boundary at this lightness and hue by bisection, then a smooth hyperbolic roll-off from
    // 75% of it so that colours up to the reach limit end up inside.
    const float thr = 0.75;
    float ach = acesAchromatic(Jts);
    float Mf = 0.0;
    // Fast path: a colour that is inside the display gamut at Mc / thr is left alone by the roll-off (d below thr), whatever the exact boundary: the search is skipped.
    // Most pixels of a picture take it; the result is the same as the search's.
    if (acesInGamut(acesFromAch(ach, ch, sh, Mc / thr)))
        Mf = Mc;
    else
    {
        float lo = 0.0, hi = 110.0;
        for (int k = 0; k < 12; k++)
        {
            float mid = 0.5 * (lo + hi);
            if (acesInGamut(acesFromAch(ach, ch, sh, mid)))
                lo = mid;
            else
                hi = mid;
        }
        if (lo > 1e-4)
        {
            float d = Mc / lo, lim = max(limitM / lo, 1.0001);
            if (d >= thr)
            {
                float s = (lim - thr) * (1.0 - thr) / (lim - 1.0);
                float nd = (d - thr) / s;
                d = thr + s * nd / (1.0 + nd);
            }
            Mf = min(d, 1.0) * lo;
        }
    }
    return saturate(acesFromAch(ach, ch, sh, Mf));
}

// Neutral axis of the SDR operator: display fraction (1.0 = diffuse white shown at paper white) of a grey of scene luminance y.
float3 cineon(float3 color)
{
    float3 x = max(color - 0.004, 0.0);
    // Return display linear; the shared output stage applies the transfer function once.
    return pow((x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06), 2.2);
}

float neutralCurve(uint mode, float y)
{
    if (mode == 1)
    {
        float a = y * (y + 0.0245786) - 0.000090537;
        float b = y * (0.983729 * y + 0.4329510) + 0.238081;
        return saturate(a / b);
    }
    if (mode == 2) return agx(float3(y, y, y)).y;
    if (mode == 3) return neutral(float3(y, y, y)).y;
    if (mode == 5) return y / (1.0 + y);
    if (mode == 6) return cineon(float3(y, y, y)).y;
    if (mode == 4) return min(acesToneScale(y), 1.0);
    return saturate(y);
}

// HDR tone curve (not the SDR curve times the peak). Up to the knee (scene luminance 0.5, about 2.5 stops over mid grey) the picture is the SDR operator's,
// so skin, mid grey and the diffuse white keep their look and exposure means the same in SDR and HDR. Above the knee the luminance follows an exponential shoulder
// that starts with the SDR curve's value and slope at the knee and approaches the display headroom R = peak / paper white asymptotically, so the highlights
// use the display's range, never exceed it, and stay monotonic with a non-zero gradient. The SDR colour (with its own desaturation of bright saturated
// colours) is scaled by the ratio of the two curves at the pixel's luminance, which keeps its hue; a final uniform scale keeps every channel under R.
float3 hdrExtend(float3 mapped, float3 hdr, uint mode, float headroom)
{
    const float knee = 0.5;
    float lum = dot(hdr, float3(0.2126, 0.7152, 0.0722));
    if (lum <= knee || headroom <= 1.0)
        return mapped * min(1.0, headroom / max(max(mapped.x, max(mapped.y, mapped.z)), 1e-6));
    float gk = neutralCurve(mode, knee);
    float slope = (neutralCurve(mode, knee + 0.01) - neutralCurve(mode, knee - 0.01)) / 0.02;
    float room = max(headroom - gk, 1e-3);
    float h = gk + room * (1.0 - exp(-(lum - knee) * slope / room));
    float g = max(neutralCurve(mode, lum), 1e-4);
    float3 outc = mapped * (h / g);
    return outc * min(1.0, headroom / max(max(outc.x, max(outc.y, outc.z)), 1e-6));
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
#ifdef NOVA_LOOK_DATA
    p.output[id.xy] = float4(hdr, 1.0);
    return;
#endif
    float3 mapped;
    if (p.mode == 1) mapped = acesHill(hdr);
    else if (p.mode == 2) mapped = agx(hdr);
    else if (p.mode == 3) mapped = neutral(hdr);
    else if (p.mode == 4) mapped = aces2(hdr);
    else if (p.mode == 5) mapped = hdr / (1.0 + hdr);
    else if (p.mode == 6) mapped = cineon(hdr);
    else mapped = saturate(hdr);

    // HDR: the SDR look up to the knee, the extended shoulder above it (hdrExtend); no tone mapping passes the scene colour through.
    if (p.outputMode != 0)
    {
        float headroom = max(p.peakNits / p.paperWhiteNits, 1.0);
        mapped = p.mode == 0 ? hdr : hdrExtend(mapped, hdr, p.mode, headroom);
    }

    float3 result;
    if (p.outputMode == 0)
    {
        float noise = hash(id.xy, 0u) - 0.5;
        result = saturate(linearToSrgb(mapped) + noise / 255.0);
    }
    else if (p.outputMode == 1)
        result = mapped * (p.paperWhiteNits / 80.0);
    else
    {
        // PQ code values of Rec.2020; a little dither (a tenth of a 10-bit step either way) hides banding in smooth gradients.
        float noise = hash(id.xy, 0u) - 0.5;
        result = saturate(pqEncode(max(rec709ToRec2020(mapped * p.paperWhiteNits), 0.0)) + noise / 1023.0);
    }
    p.output[id.xy] = float4(result, 1.0);
}
