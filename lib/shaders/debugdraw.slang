// Debug line drawing (lib/nova/debugdraw.ts): one thread per line, stepped pixel by pixel into a storage texture.
// Lines are stored as three float4 each: start (xyz), end (xyz), color (rgba). With useCamera = 0 the xy of the end
// points are pixel positions; otherwise they are world positions transformed by the column vectors c0..c3 of the
// view-projection matrix.
struct Params
{
    DescriptorHandle<StructuredBuffer<float4>> lines;
    DescriptorHandle<RWTexture2D<float4>> target;
    uint2 size;
    uint count;
    uint useCamera;
    float4 c0;
    float4 c1;
    float4 c2;
    float4 c3;
};
ConstantBuffer<Params> p : register(b0);

static const float kNear = 0.001;

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count)
        return;
    float4 a = p.lines[id.x * 3 + 0];
    float4 b = p.lines[id.x * 3 + 1];
    float4 color = p.lines[id.x * 3 + 2];

    float2 pa = a.xy;
    float2 pb = b.xy;
    if (p.useCamera != 0)
    {
        float4 ca = p.c0 * a.x + p.c1 * a.y + p.c2 * a.z + p.c3;
        float4 cb = p.c0 * b.x + p.c1 * b.y + p.c2 * b.z + p.c3;
        if (ca.w <= kNear && cb.w <= kNear)
            return;
        // Clip against the near plane so lines that pass behind the camera still draw their visible part.
        if (ca.w <= kNear)
            ca = ca + (cb - ca) * ((kNear - ca.w) / (cb.w - ca.w));
        if (cb.w <= kNear)
            cb = cb + (ca - cb) * ((kNear - cb.w) / (ca.w - cb.w));
        float2 na = ca.xy / ca.w;
        float2 nb = cb.xy / cb.w;
        pa = float2((na.x * 0.5 + 0.5) * p.size.x, (0.5 - na.y * 0.5) * p.size.y);
        pb = float2((nb.x * 0.5 + 0.5) * p.size.x, (0.5 - nb.y * 0.5) * p.size.y);
    }

    float2 d = pb - pa;
    float length2 = max(abs(d.x), abs(d.y));
    int steps = (int)min(length2, 8192.0) + 1;
    for (int i = 0; i < steps; i++)
    {
        float t = steps > 1 ? (float)i / (float)(steps - 1) : 0.0;
        float2 pos = pa + d * t;
        if (pos.x < 0 || pos.y < 0 || pos.x >= (float)p.size.x || pos.y >= (float)p.size.y)
            continue;
        p.target[uint2(pos)] = color;
    }
}
