// FFT ocean (Tessendorf): per cascade a Phillips spectrum h0 (genH0, once), its evolution in time (spectrum), an inverse 2D FFT done as 256-point
// row and column passes in groupshared memory (ifftRows, ifftCols), and the foam accumulation (foam). Three complex fields are transformed together:
//   C1 = H + i Dx, C2 = Dz + i Sx, C3 = Sz  (H height, D choppy horizontal displacement, S slope), so each output is real.
// Output textures: disp (Dx, height, Dz), slope (Sx, Sz, foam).
struct Params
{
    DescriptorHandle<RWTexture2D<float4>> h0;
    DescriptorHandle<RWTexture2D<float4>> specA;
    DescriptorHandle<RWTexture2D<float4>> specB;
    DescriptorHandle<RWTexture2D<float4>> tmpA;
    DescriptorHandle<RWTexture2D<float4>> tmpB;
    DescriptorHandle<RWTexture2D<float4>> disp;
    DescriptorHandle<RWTexture2D<float4>> slope;
    float patch;        // meters
    float time;         // seconds
    float windSpeed;    // m/s
    float windAngle;    // radians
    float amplitude;    // spectrum scale
    float depth;        // water depth for the dispersion relation (m)
    float choppy;       // horizontal displacement scale
    float foamDecay;    // per second
    float foamThreshold;
    float foamGain;
    float dt;
    uint n;
    uint seed;
    float smallWaves;   // length below which waves are suppressed (m)
};
ConstantBuffer<Params> p : register(b0);

static const float kPi = 3.14159265358979;
static const float kGravity = 9.81;

uint hashU(uint v)
{
    v ^= 2747636419u;
    v *= 2654435769u;
    v ^= v >> 16;
    v *= 2654435769u;
    v ^= v >> 16;
    v *= 2654435769u;
    return v;
}

float2 gaussian(uint2 id, uint seed)
{
    uint a = hashU(id.x * 1973u + id.y * 9277u + seed * 26699u + 1u);
    uint b = hashU(a ^ 0x9e3779b9u);
    float u1 = max((float(a >> 8) + 0.5) * (1.0 / 16777216.0), 1e-7);
    float u2 = (float(b >> 8) + 0.5) * (1.0 / 16777216.0);
    float r = sqrt(-2.0 * log(u1));
    return float2(r * cos(2.0 * kPi * u2), r * sin(2.0 * kPi * u2));
}

float2 kOf(uint2 id)
{
    return (float2(id) - float(p.n) * 0.5) * (2.0 * kPi / p.patch);
}

float2 cmul(float2 a, float2 b) { return float2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
float2 cmulI(float2 a) { return float2(-a.y, a.x); }   // a * i

[shader("compute")]
[numthreads(8, 8, 1)]
void genH0(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.n))
        return;
    RWTexture2D<float4> h0 = p.h0;
    float2 k = kOf(id.xy);
    float kLen = length(k);
    if (p.windSpeed <= 0.0 || kLen < 1e-5 || id.x == 0 || id.y == 0)
    {
        h0[id.xy] = float4(0, 0, 0, 0);
        return;
    }
    float L = p.windSpeed * p.windSpeed / kGravity;
    float2 windDir = float2(cos(p.windAngle), sin(p.windAngle));
    float kw = dot(k / kLen, windDir);
    // Phillips spectrum; waves against the wind are damped, tiny waves are suppressed.
    float ph = p.amplitude * exp(-1.0 / (kLen * L * kLen * L)) / (kLen * kLen * kLen * kLen) * kw * kw;
    if (kw < 0.0)
        ph *= 0.07;
    ph *= exp(-kLen * kLen * p.smallWaves * p.smallWaves);
    float2 g = gaussian(id.xy, p.seed);
    float2 h = g * sqrt(max(ph, 0.0) * 0.5) * (2.0 * kPi / p.patch);   // times the k-space cell size: the variance is the sum of P(k) dk^2
    h0[id.xy] = float4(h, 0, 0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void spectrum(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.n))
        return;
    RWTexture2D<float4> h0 = p.h0;
    float2 k = kOf(id.xy);
    float kLen = max(length(k), 1e-5);
    uint2 mirror = uint2((p.n - id.x) % p.n, (p.n - id.y) % p.n);
    float2 hk = h0[id.xy].xy;
    float2 hmk = h0[mirror].xy;
    float omega = sqrt(kGravity * kLen * tanh(min(kLen * p.depth, 20.0)));
    float c = cos(omega * p.time), s = sin(omega * p.time);
    float2 e = float2(c, s);
    float2 H = cmul(hk, e) + cmul(float2(hmk.x, -hmk.y), float2(c, -s));
    float2 Dx = -cmulI(H) * (k.x / kLen);
    float2 Dz = -cmulI(H) * (k.y / kLen);
    float2 Sx = cmulI(H) * k.x;
    float2 Sz = cmulI(H) * k.y;
    RWTexture2D<float4> a = p.specA;
    RWTexture2D<float4> b = p.specB;
    float2 c1 = H + cmulI(Dx);
    float2 c2 = Dz + cmulI(Sx);
    a[id.xy] = float4(c1, c2);
    b[id.xy] = float4(Sz, 0, 0);
}

groupshared float2 sh[3][256];

uint reverse8(uint v)
{
    return reversebits(v) >> 24;
}

// Inverse FFT of the 256 values of the three complex fields held in sh[], by 128 threads.
void ifft256(uint tid)
{
    GroupMemoryBarrierWithGroupSync();
    for (uint s = 1; s <= 8; s++)
    {
        uint m = 1u << s;
        uint half_ = m >> 1;
        uint group = tid / half_;
        uint k = tid % half_;
        uint i = group * m + k;
        uint j = i + half_;
        float ang = 2.0 * kPi * float(k) / float(m);
        float2 w = float2(cos(ang), sin(ang));
        for (uint f = 0; f < 3; f++)
        {
            float2 u = sh[f][i];
            float2 t = cmul(w, sh[f][j]);
            sh[f][i] = u + t;
            sh[f][j] = u - t;
        }
        GroupMemoryBarrierWithGroupSync();
    }
}

[shader("compute")]
[numthreads(128, 1, 1)]
void ifftRows(uint3 gid : SV_GroupID, uint3 tid : SV_GroupThreadID)
{
    uint row = gid.x;
    RWTexture2D<float4> a = p.specA;
    RWTexture2D<float4> b = p.specB;
    for (uint h = 0; h < 2; h++)
    {
        uint x = tid.x + h * 128u;
        float4 va = a[uint2(x, row)];
        float4 vb = b[uint2(x, row)];
        uint r = reverse8(x);
        sh[0][r] = va.xy;
        sh[1][r] = va.zw;
        sh[2][r] = vb.xy;
    }
    ifft256(tid.x);
    RWTexture2D<float4> ta = p.tmpA;
    RWTexture2D<float4> tb = p.tmpB;
    for (uint h2 = 0; h2 < 2; h2++)
    {
        uint x = tid.x + h2 * 128u;
        ta[uint2(x, row)] = float4(sh[0][x], sh[1][x]);
        tb[uint2(x, row)] = float4(sh[2][x], 0, 0);
    }
}

[shader("compute")]
[numthreads(128, 1, 1)]
void ifftCols(uint3 gid : SV_GroupID, uint3 tid : SV_GroupThreadID)
{
    uint col = gid.x;
    RWTexture2D<float4> ta = p.tmpA;
    RWTexture2D<float4> tb = p.tmpB;
    for (uint h = 0; h < 2; h++)
    {
        uint y = tid.x + h * 128u;
        float4 va = ta[uint2(col, y)];
        float4 vb = tb[uint2(col, y)];
        uint r = reverse8(y);
        sh[0][r] = va.xy;
        sh[1][r] = va.zw;
        sh[2][r] = vb.xy;
    }
    ifft256(tid.x);
    RWTexture2D<float4> disp = p.disp;
    RWTexture2D<float4> slope = p.slope;
    for (uint h2 = 0; h2 < 2; h2++)
    {
        uint y = tid.x + h2 * 128u;
        // The spectrum is centered (k = 0 in the middle), which multiplies the result by (-1)^(x+y).
        float sign = ((col + y) & 1u) != 0u ? -1.0 : 1.0;
        float height = sh[0][y].x * sign;
        float dx = sh[0][y].y * sign;
        float dz = sh[1][y].x * sign;
        float sx = sh[1][y].y * sign;
        float sz = sh[2][y].x * sign;
        float foam = slope[uint2(col, y)].z;
        disp[uint2(col, y)] = float4(dx * p.choppy, height, dz * p.choppy, 0);
        slope[uint2(col, y)] = float4(sx, sz, foam, 0);
    }
}

[shader("compute")]
[numthreads(8, 8, 1)]
void foam(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.n))
        return;
    RWTexture2D<float4> disp = p.disp;
    RWTexture2D<float4> slope = p.slope;
    uint n = p.n;
    uint2 xp = uint2((id.x + 1) % n, id.y), xm = uint2((id.x + n - 1) % n, id.y);
    uint2 zp = uint2(id.x, (id.y + 1) % n), zm = uint2(id.x, (id.y + n - 1) % n);
    float texel = p.patch / float(n);
    float2 ddx = (disp[xp].xz - disp[xm].xz) / (2.0 * texel);   // d(Dx, Dz) / dx
    float2 ddz = (disp[zp].xz - disp[zm].xz) / (2.0 * texel);   // d(Dx, Dz) / dz
    float J = (1.0 + ddx.x) * (1.0 + ddz.y) - ddx.y * ddz.x;
    float source = saturate((p.foamThreshold - J) * p.foamGain);
    float4 s = slope[id.xy];
    s.z = max(s.z * exp(-p.foamDecay * p.dt), source);
    slope[id.xy] = s;
}
