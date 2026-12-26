// HDR output helpers shared by the tone mapping and the UI composite: ST.2084 (PQ) transfer functions and the Rec.709 <-> Rec.2020 primaries.
// The CPU twins are lib/nova/render/hdr.ts (pqEncode, pqDecode, rec709ToRec2020); lib-tests compares both.

static const float kPqM1 = 0.1593017578125;
static const float kPqM2 = 78.84375;
static const float kPqC1 = 0.8359375;
static const float kPqC2 = 18.8515625;
static const float kPqC3 = 18.6875;

/// ST.2084 inverse EOTF: absolute luminance in nits (0..10000) to the PQ code value 0..1.
float3 pqEncode(float3 nits)
{
    float3 y = pow(max(nits / 10000.0, 0.0), kPqM1);
    return pow((kPqC1 + kPqC2 * y) / (1.0 + kPqC3 * y), kPqM2);
}

/// ST.2084 EOTF: PQ code value 0..1 to absolute luminance in nits.
float3 pqDecode(float3 code)
{
    float3 e = pow(clamp(code, 0.0, 1.0), 1.0 / kPqM2);
    float3 y = max(e - kPqC1, 0.0) / (kPqC2 - kPqC3 * e);
    return 10000.0 * pow(y, 1.0 / kPqM1);
}

/// Linear Rec.709 to linear Rec.2020 (ITU-R BT.2087; white maps to white).
float3 rec709ToRec2020(float3 c)
{
    const float3x3 m = float3x3(0.627404, 0.329283, 0.043313, 0.069097, 0.919540, 0.011362, 0.016391, 0.088013, 0.895595);
    return mul(m, c);
}

float3 rec2020ToRec709(float3 c)
{
    const float3x3 m = float3x3(1.660491, -0.587641, -0.072850, -0.124550, 1.132900, -0.008349, -0.018151, -0.100579, 1.118730);
    return mul(m, c);
}
