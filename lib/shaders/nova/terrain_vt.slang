// Terrain virtual texture page generator (Q9, ADR 0032, lib/nova/fx/terrain.ts and lib/nova/render/vtex.ts): one dispatch draws one page (128 x 128 texels
// plus the 8 texel border) of the terrain colour into a tile of the RGBA8 page pool. It is the GPU version of `terrainColor` in terrain.ts: the layers (grass,
// dirt, rock, snow, sand, wet) are blended by height, slope and noise, and the height is the 4 m heightmap (a buffer, bilinear) plus the fine detail noise.
// The noise is the same integer hash as the CPU one, so a page is the same picture on the CPU (up to float rounding).
import nova.common;

struct Params
{
    DescriptorHandle<RWTexture2D<float4>> pool;
    DescriptorHandle<StructuredBuffer<float>> grid;   // coarse heights, `res` x `res`, `cell` meters apart, from (-half, -half)
    float2 origin;      // world x, z of the top left texel centre of the tile (border included)
    float texel;        // meters per texel of the page's level
    uint2 tileOrigin;   // first texel of the tile in the pool
    uint res;
    float cell;
    float half;
    uint seed;
    float heightScale;
    uint detail;        // 1: the fine detail noise is part of the height (texels of 1 m or finer)
    uint pad;
};
ConstantBuffer<Params> p : register(b0);

static const uint kTile = 144u;

float hash2(int ix, int iz, int seed)
{
    uint h = asuint(ix) * 374761393u ^ asuint(iz) * 668265263u ^ asuint(seed) * 2147483647u;
    h = (h ^ (h >> 13)) * 1274126177u;
    h ^= h >> 16;
    return float(h) / 4294967296.0;
}

float valueNoise(float x, float z, int seed)
{
    float fx0 = floor(x), fz0 = floor(z);
    int ix = int(fx0), iz = int(fz0);
    float fx = x - fx0, fz = z - fz0;
    float ux = fx * fx * (3.0 - 2.0 * fx), uz = fz * fz * (3.0 - 2.0 * fz);
    float a = hash2(ix, iz, seed), b = hash2(ix + 1, iz, seed), c = hash2(ix, iz + 1, seed), d = hash2(ix + 1, iz + 1, seed);
    return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

float fbm(float x, float z, int octaves, int seed)
{
    float sum = 0.0, amp = 0.5, norm = 0.0;
    for (int i = 0; i < octaves; i++)
    {
        sum += valueNoise(x, z, seed + i * 31) * amp;
        norm += amp;
        x = x * 2.03 + 17.1;
        z = z * 2.03 + 5.3;
        amp *= 0.5;
    }
    return sum / norm;
}

float smoothstepRange(float a, float b, float x)
{
    float t = saturate((x - a) / (b - a));
    return t * t * (3.0 - 2.0 * t);
}

float coarseHeight(float x, float z)
{
    float fx = clamp((x + p.half) / p.cell, 0.0, float(p.res) - 1.001);
    float fz = clamp((z + p.half) / p.cell, 0.0, float(p.res) - 1.001);
    uint ix = uint(fx), iz = uint(fz);
    float tx = fx - float(ix), tz = fz - float(iz);
    float a = p.grid[iz * p.res + ix], b = p.grid[iz * p.res + ix + 1u], c = p.grid[(iz + 1u) * p.res + ix], d = p.grid[(iz + 1u) * p.res + ix + 1u];
    return a + (b - a) * tx + (c - a) * tz + (a - b - c + d) * tx * tz;
}

float heightAt(float x, float z)
{
    float h = coarseHeight(x, z);
    if (p.detail != 0u)
    {
        int s = int(p.seed) * 7;
        h += ((valueNoise(x * 0.5, z * 0.5, s) - 0.5) * 1.2 + (valueNoise(x * 2.0, z * 2.0, s + 3) - 0.5) * 0.35 + (valueNoise(x * 6.0, z * 6.0, s + 5) - 0.5) * 0.08) * p.heightScale;
    }
    return h;
}

float3 terrainColor(float x, float z, float h, float ny)
{
    int seed = int(p.seed);
    float patch = fbm(x * 0.02, z * 0.02, 3, seed + 1);
    float fine = valueNoise(x * 0.9, z * 0.9, seed + 2);
    float slope = 1.0 - ny;
    float3 c = lerp(float3(0.2, 0.3, 0.1), float3(0.36, 0.44, 0.16), saturate(patch * 1.6 - 0.3 + (fine - 0.5) * 0.4));
    float dirt = smoothstepRange(0.55, 0.75, fbm(x * 0.008 + 9.0, z * 0.008 + 4.0, 3, seed + 3)) * 0.8 + smoothstepRange(0.1, 0.25, slope) * 0.4;
    c = lerp(c, float3(0.36, 0.28, 0.19), saturate(dirt));
    float rock = smoothstepRange(0.22, 0.4, slope + (patch - 0.5) * 0.1);
    c = lerp(c, lerp(float3(0.33, 0.31, 0.29), float3(0.52, 0.49, 0.45), valueNoise(x * 0.3, z * 0.3, seed + 4)), rock);
    float snow = smoothstepRange(240.0, 280.0, h + (patch - 0.5) * 60.0) * (1.0 - smoothstepRange(0.35, 0.6, slope));
    c = lerp(c, float3(0.93, 0.94, 0.97), snow);
    float sand = (1.0 - smoothstepRange(1.8, 4.5, h + (fine - 0.5) * 2.0)) * (1.0 - rock);
    c = lerp(c, float3(0.76, 0.69, 0.5), sand);
    float wet = 1.0 - smoothstepRange(-0.5, 0.8, h);
    return lerp(c, c * 0.55, wet);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= kTile || id.y >= kTile)
        return;
    float x = p.origin.x + float(id.x) * p.texel;
    float z = p.origin.y + float(id.y) * p.texel;
    float step = max(p.texel, 0.5);
    if (p.detail == 0u)
        step = 4.0;
    float h = heightAt(x, z);
    float dx = heightAt(x + step, z) - heightAt(x - step, z);
    float dz = heightAt(x, z + step) - heightAt(x, z - step);
    float nx = -dx / (2.0 * step), nz = -dz / (2.0 * step);
    float ny = 1.0 / sqrt(nx * nx + 1.0 + nz * nz);
    float3 c = saturate(terrainColor(x, z, h, ny));
    p.pool[p.tileOrigin + id.xy] = float4(c, 1.0);
}
