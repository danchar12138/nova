// Volumetric clouds: the tileable noise textures, generated once on the GPU.
//   shape  (128^3 rgba8): r = Perlin-Worley base shape, g/b/a = inverted Worley at 3 frequencies
//   detail (32^3 rgba8):  r/g/b = inverted Worley at 3 frequencies (erodes the edges)
//   weather (256^2 rgba8): r = coverage noise, g = cloud type noise, b = second coverage octave set
struct Params
{
    DescriptorHandle<RWTexture3D<float4>> shape;
    DescriptorHandle<RWTexture3D<float4>> detail;
    DescriptorHandle<RWTexture2D<float4>> weather;
    uint size;
};
ConstantBuffer<Params> p : register(b0);

float3 hash33(float3 p3)
{
    p3 = frac(p3 * float3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yxz + 33.33);
    return frac((p3.xxy + p3.yxx) * p3.zyx);
}

float hash13(float3 p3)
{
    p3 = frac(p3 * 0.1031);
    p3 += dot(p3, p3.zyx + 31.32);
    return frac((p3.x + p3.y) * p3.z);
}

float3 wrapCell(float3 c, float period)
{
    return c - period * floor(c / period);
}

// Periodic Worley noise, 1 - nearest feature distance (cells of 1 / freq).
float worley(float3 uvw, float freq)
{
    float3 p = uvw * freq;
    float3 cell = floor(p);
    float3 f = frac(p);
    float best = 1e9;
    for (int z = -1; z <= 1; z++)
        for (int y = -1; y <= 1; y++)
            for (int x = -1; x <= 1; x++)
            {
                float3 o = float3(x, y, z);
                float3 h = hash33(wrapCell(cell + o, freq));
                float3 d = o + h - f;
                best = min(best, dot(d, d));
            }
    return 1.0 - saturate(sqrt(best));
}

// Periodic gradient-free value noise.
float perlinish(float3 uvw, float freq)
{
    float3 p = uvw * freq;
    float3 cell = floor(p);
    float3 f = frac(p);
    f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    float v[8];
    for (int i = 0; i < 8; i++)
    {
        float3 o = float3(i & 1, (i >> 1) & 1, (i >> 2) & 1);
        v[i] = hash13(wrapCell(cell + o, freq));
    }
    return lerp(lerp(lerp(v[0], v[1], f.x), lerp(v[2], v[3], f.x), f.y), lerp(lerp(v[4], v[5], f.x), lerp(v[6], v[7], f.x), f.y), f.z);
}

float remap(float v, float lo, float hi, float newLo, float newHi)
{
    return newLo + (saturate((v - lo) / max(hi - lo, 1e-5))) * (newHi - newLo);
}

[shader("compute")]
[numthreads(4, 4, 4)]
void shape(uint3 id : SV_DispatchThreadID)
{
    uint n = p.size;
    if (any(id >= n))
        return;
    float3 uvw = (float3(id) + 0.5) / float(n);
    float pf = perlinish(uvw, 4.0) * 0.6 + perlinish(uvw, 8.0) * 0.3 + perlinish(uvw, 16.0) * 0.1;
    float w1 = worley(uvw, 4.0), w2 = worley(uvw, 8.0), w3 = worley(uvw, 16.0);
    float wfbm = w1 * 0.625 + w2 * 0.25 + w3 * 0.125;
    float pw = remap(pf, 0.0, 1.0, wfbm, 1.0);
    RWTexture3D<float4> o = p.shape;
    o[id] = float4(pw, w1, w2, w3);
}

[shader("compute")]
[numthreads(4, 4, 4)]
void detail(uint3 id : SV_DispatchThreadID)
{
    uint n = p.size;
    if (any(id >= n))
        return;
    float3 uvw = (float3(id) + 0.5) / float(n);
    RWTexture3D<float4> o = p.detail;
    o[id] = float4(worley(uvw, 2.0), worley(uvw, 4.0), worley(uvw, 8.0), 1);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void weather(uint3 id : SV_DispatchThreadID)
{
    uint n = p.size;
    if (any(id.xy >= n))
        return;
    float3 uvw = float3((float2(id.xy) + 0.5) / float(n), 0.37);
    float c = perlinish(uvw, 3.0) * 0.5 + perlinish(uvw, 6.0) * 0.3 + perlinish(uvw, 12.0) * 0.15 + perlinish(uvw, 24.0) * 0.05;
    float t = perlinish(uvw + 0.5, 2.0) * 0.7 + perlinish(uvw + 0.25, 5.0) * 0.3;
    float c2 = perlinish(uvw + 0.8, 8.0) * 0.6 + perlinish(uvw + 0.1, 16.0) * 0.4;
    RWTexture2D<float4> o = p.weather;
    o[id.xy] = float4(c, t, c2, 1);
}
