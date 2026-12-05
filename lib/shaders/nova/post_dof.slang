// Depth of field with a bokeh gather. Three entry points:
//   prepare: circle of confusion (signed radius in output pixels, negative in front of the focus plane) from the physical camera,
//            stored in the alpha of a copy of the image.
//   tile:    largest circle radius per tile (one 8x8 thread group per tile).
//   gather:  each pixel gathers the samples whose circle reaches it, golden angle (Vogel) pattern rotated per pixel. Samples in front
//            of the focus plane form a separate near layer that is composited over the rest, so a blurred foreground has a soft
//            transparent edge; samples behind the pixel's own depth are rejected so sharp objects do not receive their background.
import nova.post_common;

struct Params
{
    DescriptorHandle<Texture2D<float4>> input;      // prepare: the scene; gather: the prepared image (rgb + circle radius)
    DescriptorHandle<Texture2D<float>> depth;       // linear depth, render size
    DescriptorHandle<Texture2D<float4>> tiles;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    uint2 renderSize;
    uint2 tileGrid;
    uint tile;
    float cocScale;      // radius in pixels of a point at infinity (before clamping)
    float focusDistance; // meters
    float maxRadius;     // pixels
    int taps;            // upper limit of samples per pixel
    int blades;          // 0 = round aperture, else number of aperture blades (3 to 12)
    float bladeRotation; // radians
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void prepare(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> input = p.input;
    Texture2D<float> depth = p.depth;
    RWTexture2D<float4> output = p.output;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    int2 rc = clamp(int2(uv * float2(p.renderSize)), int2(0, 0), int2(p.renderSize) - 1);
    float z = depth.Load(int3(rc, 0));
    // Thin lens: c = A f / (S1 - f) * (S2 - S1) / S2 with A = f / N. `cocScale` holds the pixel scale of the leading factor; nothing drawn
    // (sky) is at infinity, where (S2 - S1) / S2 = 1.
    float k = z > 0.0 ? (z - p.focusDistance) / z : 1.0;
    float coc = clamp(p.cocScale * k, -p.maxRadius, p.maxRadius);
    float3 c = postSanitize(input.Load(int3(id.xy, 0)).rgb);
    output[id.xy] = float4(c, coc);
}

groupshared float gMax[64];

[shader("compute")]
[numthreads(8, 8, 1)]
void tile(uint3 gid : SV_GroupID, uint3 gtid : SV_GroupThreadID)
{
    Texture2D<float4> input = p.input;
    float best = 0.0;
    for (uint y = gtid.y; y < p.tile; y += 8)
    {
        for (uint x = gtid.x; x < p.tile; x += 8)
        {
            uint2 px = gid.xy * p.tile + uint2(x, y);
            if (px.x < p.size.x && px.y < p.size.y)
                best = max(best, abs(input.Load(int3(px, 0)).a));
        }
    }
    uint t = gtid.y * 8 + gtid.x;
    gMax[t] = best;
    GroupMemoryBarrierWithGroupSync();
    for (uint s = 32; s > 0; s >>= 1)
    {
        if (t < s)
            gMax[t] = max(gMax[t], gMax[t + s]);
        GroupMemoryBarrierWithGroupSync();
    }
    if (t == 0 && all(gid.xy < p.tileGrid))
    {
        RWTexture2D<float4> output = p.output;
        output[gid.xy] = float4(gMax[0], 0.0, 0.0, 0.0);
    }
}

// Distance scale that turns the unit disc into the aperture polygon: a point at angle `a` is inside the polygon of circumradius r
// when length / bladeShape(a) <= r.
float bladeShape(float angle)
{
    if (p.blades < 3)
        return 1.0;
    float sector = 2.0 * kPostPi / float(p.blades);
    float a = fmod(angle - p.bladeRotation + 4.0 * kPostPi, sector) - 0.5 * sector;
    return cos(kPostPi / float(p.blades)) / cos(a);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void gather(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> input = p.input;
    Texture2D<float4> tiles = p.tiles;
    RWTexture2D<float4> output = p.output;
    float4 self = input.Load(int3(id.xy, 0));
    int2 tc = int2(id.xy) / int(p.tile);
    float radius = 0.0;
    for (int j = -1; j <= 1; j++)
    {
        for (int i = -1; i <= 1; i++)
        {
            int2 t = clamp(tc + int2(i, j), int2(0, 0), int2(p.tileGrid) - 1);
            radius = max(radius, tiles.Load(int3(t, 0)).x);
        }
    }
    if (radius < 0.5)
    {
        output[id.xy] = float4(self.rgb, 1.0);
        return;
    }
    float cocP = self.a;
    int n = clamp(int(ceil(radius * 2.5)), 8, p.taps);
    float rotation = postGradientNoise(float2(id.xy)) * 2.0 * kPostPi;
    // Each tap stands for the area R^2 / n (in units of pixels / pi); the weight of a sample is its coverage / its own circle area.
    float tapArea = radius * radius / float(n);

    float3 nearSum = float3(0.0, 0.0, 0.0);
    float nearWeight = 0.0;
    float3 farSum = float3(0.0, 0.0, 0.0);
    float farWeight = 0.0;
    float tolerance = 1.0 + 0.5 * abs(cocP);

    // The pixel itself: one pixel of area.
    {
        float rq = max(abs(cocP), 0.5);
        float w = 1.0 / (kPostPi * rq * rq);
        if (cocP < -0.5)
        {
            nearSum += self.rgb * w;
            nearWeight += w;
        }
        else
        {
            farSum += self.rgb * w;
            farWeight += w;
        }
    }
    for (int k = 0; k < n; k++)
    {
        float r = sqrt((float(k) + 0.5) / float(n)) * radius;
        float a = float(k) * kPostGoldenAngle + rotation;
        float2 offset = float2(cos(a), sin(a)) * r;
        int2 q = clamp(int2(id.xy) + int2(floor(offset + 0.5)), int2(0, 0), int2(p.size) - 1);
        float4 s = input.Load(int3(q, 0));
        float rq = abs(s.a);
        float d = r / bladeShape(a);
        float cover = saturate(rq - d + 0.5);
        // Samples in focus (circle under a pixel) only ever contribute to themselves: skipping them keeps sharp areas free of tap noise.
        if (cover <= 0.0 || rq < 1.0)
            continue;
        // Reject samples that lie behind this pixel by more than a tolerance: they are hidden by it.
        float visible = saturate(1.0 - (s.a - cocP) / tolerance);
        float w = cover * visible * tapArea / (max(rq, 0.5) * max(rq, 0.5));
        if (s.a < -0.5)
        {
            nearSum += s.rgb * w;
            nearWeight += w;
        }
        else
        {
            farSum += s.rgb * w;
            farWeight += w;
        }
    }
    float3 farColor = farWeight > 1.0e-6 ? farSum / farWeight : self.rgb;
    float3 nearColor = nearWeight > 1.0e-6 ? nearSum / nearWeight : farColor;
    float alpha = saturate(nearWeight);
    output[id.xy] = float4(lerp(farColor, nearColor, alpha), 1.0);
}
