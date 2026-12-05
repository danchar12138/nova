// Per-object motion blur (McGuire et al. 2012, "A Reconstruction Filter for Plausible Motion Blur"). Two entry points:
//   tile:   one thread group per tile of `tile` render pixels; writes the largest blur vector (output pixels) of the tile.
//   gather: reads the largest vector of the 3x3 tiles around the pixel, takes `taps` jittered samples along it and weights them by
//           depth order and by how far each sample's own blur reaches this pixel (so a moving object smears over a still
//           background and a still object stays sharp in front of a moving one).
// The blur vector of a pixel is its motion (uv units, per frame) times the output size times `scale` (shutter time / frame time).
import nova.post_common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<Texture2D<float2>> motion;      // render size, uv units
    DescriptorHandle<Texture2D<float>> depth;        // render size, linear depth in meters (0 = nothing drawn)
    DescriptorHandle<Texture2D<float4>> tiles;       // tile grid, xy = largest blur vector in the tile
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> linearClamp;
    uint2 size;          // output size
    uint2 renderSize;
    uint2 tileGrid;
    uint tile;           // tile edge in render pixels
    float scale;         // shutter time / frame time, times the user's intensity
    float maxPixels;     // longest blur vector, output pixels
    int taps;
};
ConstantBuffer<Params> p : register(b0);

float2 blurVector(int2 renderPixel)
{
    Texture2D<float2> motion = p.motion;
    float2 v = motion.Load(int3(renderPixel, 0)) * float2(p.size) * p.scale;
    float len = length(v);
    return len > p.maxPixels ? v * (p.maxPixels / len) : v;
}

groupshared float2 gVelocity[64];

[shader("compute")]
[numthreads(8, 8, 1)]
void tile(uint3 gid : SV_GroupID, uint3 gtid : SV_GroupThreadID)
{
    float2 best = float2(0.0, 0.0);
    float bestLen = -1.0;
    for (uint y = gtid.y; y < p.tile; y += 8)
    {
        for (uint x = gtid.x; x < p.tile; x += 8)
        {
            int2 px = int2(gid.xy * p.tile + uint2(x, y));
            if (px.x >= int(p.renderSize.x) || px.y >= int(p.renderSize.y))
                continue;
            float2 v = blurVector(px);
            float len = dot(v, v);
            if (len > bestLen)
            {
                bestLen = len;
                best = v;
            }
        }
    }
    uint t = gtid.y * 8 + gtid.x;
    gVelocity[t] = best;
    GroupMemoryBarrierWithGroupSync();
    for (uint s = 32; s > 0; s >>= 1)
    {
        if (t < s && dot(gVelocity[t + s], gVelocity[t + s]) > dot(gVelocity[t], gVelocity[t]))
            gVelocity[t] = gVelocity[t + s];
        GroupMemoryBarrierWithGroupSync();
    }
    if (t == 0 && all(gid.xy < p.tileGrid))
    {
        RWTexture2D<float4> output = p.output;
        output[gid.xy] = float4(gVelocity[0], 0.0, 0.0);
    }
}

float depthAt(int2 renderPixel)
{
    Texture2D<float> depth = p.depth;
    float z = depth.Load(int3(renderPixel, 0));
    return z > 0.0 ? z : 1.0e4;   // nothing drawn: infinitely far
}

// 1 when `a` is in front of (or level with) `b`, fading to 0 when it is behind by more than a soft extent.
float softDepthCompare(float a, float b)
{
    return saturate(1.0 - (a - b) / (0.05 * max(b, 1.0)));
}

float cone(float dist, float len) { return saturate(1.0 - dist / max(len, 1.0e-3)); }
float cylinder(float dist, float len) { return 1.0 - smoothstep(0.95 * len, 1.05 * len, dist); }

[shader("compute")]
[numthreads(8, 8, 1)]
void gather(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> input = p.input;
    Texture2D<float4> tiles = p.tiles;
    RWTexture2D<float4> output = p.output;
    SamplerState smp = p.linearClamp;
    float2 pos = float2(id.xy) + 0.5;
    float2 uv = pos / float2(p.size);
    float4 center = input.Load(int3(id.xy, 0));

    // Largest blur vector in the 3x3 tiles around this pixel.
    int2 tc = int2(uv * float2(p.renderSize) / float(p.tile));
    float2 vN = float2(0.0, 0.0);
    float nLen = 0.0;
    for (int j = -1; j <= 1; j++)
    {
        for (int i = -1; i <= 1; i++)
        {
            int2 t = clamp(tc + int2(i, j), int2(0, 0), int2(p.tileGrid) - 1);
            float2 v = tiles.Load(int3(t, 0)).xy;
            float l = dot(v, v);
            if (l > nLen)
            {
                nLen = l;
                vN = v;
            }
        }
    }
    float blurLen = sqrt(nLen);
    if (blurLen < 0.5)
    {
        output[id.xy] = center;
        return;
    }
    int2 rc = clamp(int2(uv * float2(p.renderSize)), int2(0, 0), int2(p.renderSize) - 1);
    float2 vC = blurVector(rc);
    float lenC = length(vC);
    float zC = depthAt(rc);
    float jitter = postGradientNoise(float2(id.xy)) - 0.5;

    float weight = 1.0 / max(1.0, lenC);
    float3 sum = center.rgb * weight;
    for (int k = 0; k < p.taps; k++)
    {
        // Samples spread over [-0.5, 0.5] of the vector, jittered by a static per-pixel offset.
        float t = ((float(k) + 0.5 + jitter) / float(p.taps) - 0.5);
        float2 samplePos = pos + vN * t;
        float2 suv = samplePos / float2(p.size);
        if (any(suv < 0.0) || any(suv > 1.0))
            continue;
        int2 rcY = clamp(int2(suv * float2(p.renderSize)), int2(0, 0), int2(p.renderSize) - 1);
        float2 vY = blurVector(rcY);
        float zY = depthAt(rcY);
        float dist = length(vN * t);
        float lenY = length(vY);
        // Reach is half the blur length: a trail extends half a vector to each side of its pixel.
        float alpha = softDepthCompare(zY, zC) * cone(dist, 0.5 * lenY)
                    + softDepthCompare(zC, zY) * cone(dist, 0.5 * lenC)
                    + 2.0 * cylinder(dist, 0.5 * lenY) * cylinder(dist, 0.5 * lenC);
        sum += input.SampleLevel(smp, suv, 0).rgb * alpha;
        weight += alpha;
    }
    output[id.xy] = float4(sum / max(weight, 1.0e-4), center.a);
}
