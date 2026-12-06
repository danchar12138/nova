// Noise library shared with the CPU (lib/nova/procgen/noise.ts): same PCG3D hash, lattice, gradient set and quintic fade, so a value computed in a
// shader equals the CPU value for the same point and seed up to float rounding. `import nova.noise;`
//   float h = noiseFbm3(p * 0.01, 7u, 5, 2.0, 0.5);   // -1..1
uint3 noisePcg3d(uint3 v)
{
    v = v * 1664525u + 1013904223u;
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    v ^= v >> 16u;
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    return v;
}

uint3 noiseHash(int3 cell, uint seed)
{
    return noisePcg3d(uint3(uint(cell.x), uint(cell.y), uint(cell.z) + seed * 747796405u));
}

float noiseFade(float t) { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }

float noiseUnit(uint h) { return float(h) * (1.0 / 4294967296.0); }

static const float3 kNoiseGrad[16] = {
    float3(1, 1, 0), float3(-1, 1, 0), float3(1, -1, 0), float3(-1, -1, 0), float3(1, 0, 1), float3(-1, 0, 1), float3(1, 0, -1), float3(-1, 0, -1),
    float3(0, 1, 1), float3(0, -1, 1), float3(0, 1, -1), float3(0, -1, -1), float3(1, 1, 0), float3(-1, 1, 0), float3(0, -1, 1), float3(0, -1, -1),
};

float noiseValue3(float3 p, uint seed)
{
    int3 f = int3(floor(p));
    float3 t = float3(noiseFade(p.x - float(f.x)), noiseFade(p.y - float(f.y)), noiseFade(p.z - float(f.z)));
    float c[8];
    for (int i = 0; i < 8; i++)
        c[i] = noiseUnit(noiseHash(f + int3(i & 1, (i >> 1) & 1, (i >> 2) & 1), seed).x) * 2.0 - 1.0;
    return lerp(lerp(lerp(c[0], c[1], t.x), lerp(c[2], c[3], t.x), t.y), lerp(lerp(c[4], c[5], t.x), lerp(c[6], c[7], t.x), t.y), t.z);
}

float noisePerlin3(float3 p, uint seed)
{
    int3 f = int3(floor(p));
    float3 r = p - float3(f);
    float3 t = float3(noiseFade(r.x), noiseFade(r.y), noiseFade(r.z));
    float g[8];
    for (int i = 0; i < 8; i++)
    {
        int3 d = int3(i & 1, (i >> 1) & 1, (i >> 2) & 1);
        float3 gr = kNoiseGrad[noiseHash(f + d, seed).x & 15u];
        g[i] = dot(gr, r - float3(d));
    }
    return lerp(lerp(lerp(g[0], g[1], t.x), lerp(g[2], g[3], t.x), t.y), lerp(lerp(g[4], g[5], t.x), lerp(g[6], g[7], t.x), t.y), t.z);
}

/// Worley noise: x = distance to the nearest feature point (F1), y = to the second nearest (F2).
float2 noiseWorley3(float3 p, uint seed)
{
    int3 f = int3(floor(p));
    float f1 = 8.0, f2 = 8.0;
    for (int dz = -1; dz <= 1; dz++)
        for (int dy = -1; dy <= 1; dy++)
            for (int dx = -1; dx <= 1; dx++)
            {
                int3 cell = f + int3(dx, dy, dz);
                uint3 h = noiseHash(cell, seed);
                float3 d = float3(cell) + float3(noiseUnit(h.x), noiseUnit(h.y), noiseUnit(h.z)) - p;
                float dist = length(d);
                if (dist < f1) { f2 = f1; f1 = dist; }
                else if (dist < f2) f2 = dist;
            }
    return float2(f1, f2);
}

float noiseFbm3(float3 p, uint seed, int octaves, float lacunarity, float gain)
{
    float sum = 0.0, amp = 1.0, norm = 0.0, f = 1.0;
    for (int i = 0; i < octaves; i++)
    {
        sum += amp * noisePerlin3(p * f, seed + uint(i) * 31u);
        norm += amp;
        amp *= gain;
        f *= lacunarity;
    }
    return sum / norm;
}

float noiseRidged3(float3 p, uint seed, int octaves, float lacunarity, float gain)
{
    float sum = 0.0, amp = 1.0, norm = 0.0, f = 1.0;
    for (int i = 0; i < octaves; i++)
    {
        float r = 1.0 - abs(noisePerlin3(p * f, seed + uint(i) * 31u));
        sum += amp * r * r;
        norm += amp;
        amp *= gain;
        f *= lacunarity;
    }
    return sum / norm;
}
