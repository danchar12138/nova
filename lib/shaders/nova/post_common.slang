// nova/post_common: small helpers shared by the post processing shaders (`import nova.post_common;`).

static const float kPostPi = 3.14159265358979;
static const float kPostGoldenAngle = 2.39996322972865;

float postLuma(float3 c) { return dot(c, float3(0.2126, 0.7152, 0.0722)); }

// Interleaved gradient noise (Jimenez 2014): a cheap, well distributed per-pixel value in [0, 1). Static (no time input) on purpose,
// so effects that use it for sample rotation do not flicker on a still camera.
float postGradientNoise(float2 pixel)
{
    return frac(52.9829189 * frac(dot(pixel, float2(0.06711056, 0.00583715))));
}

uint postPcg(uint v)
{
    uint state = v * 747796405u + 2891336453u;
    uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
    return (word >> 22u) ^ word;
}

// Hash of a 2D cell and a seed to a float in [0, 1).
float postHash(uint2 cell, uint seed)
{
    uint h = postPcg(cell.x + postPcg(cell.y + postPcg(seed)));
    return float(h >> 8) * (1.0 / 16777216.0);
}

// Replaces NaN and infinity (which would smear over the whole image through a blur) and clamps to the half float range.
float3 postSanitize(float3 c)
{
    c = select(isfinite(c), c, float3(0.0, 0.0, 0.0));
    return clamp(c, 0.0, 60000.0);
}
