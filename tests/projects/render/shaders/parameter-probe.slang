struct Inner { float values[3]; float2 uv[2]; };
struct Transform { half2x2 warp; float3 offset; };
struct Params
{
    DescriptorHandle<RWStructuredBuffer<float4>> output;
#if PROBE == 0
    half gain;
    half3 tint;
    half2x2 warp;
    uint16_t code;
    int16_t bias;
    half2 weights[2];
#elif PROBE == 1
    float3x3 basis;
    row_major float2x3 rect;
#elif PROBE == 2
    Inner nested;
#elif PROBE == 3
    float3x2 batched[2];
#elif PROBE == 4
    Transform transforms[2];
#endif
    float tail;
};
ConstantBuffer<Params> p : register(b0);
[numthreads(1, 1, 1)]
void main()
{
    RWStructuredBuffer<float4> o = p.output;
#if PROBE == 0
    o[0] = float4(p.gain, p.tint);
    o[1] = float4(p.warp[0], p.warp[1]);
    o[2] = float4(p.code, p.bias, p.tail, 0);
    o[3] = float4(p.weights[0], p.weights[1]);
#elif PROBE == 1
    o[0] = float4(p.basis[0], p.rect[0][0]);
    o[1] = float4(p.basis[1], p.rect[0][1]);
    o[2] = float4(p.basis[2], p.rect[0][2]);
    o[3] = float4(p.rect[1], p.tail);
#elif PROBE == 2
    o[0] = float4(p.nested.values[0], p.nested.values[1], p.nested.values[2], p.tail);
    o[1] = float4(p.nested.uv[0], p.nested.uv[1]);
#elif PROBE == 3
    o[3] = float4(p.tail, 0, 0, 0);
    for (uint j = 0; j < 3; j++) o[j] = float4(p.batched[0][j], p.batched[1][j]);
#elif PROBE == 4
    for (uint j = 0; j < 2; j++)
    {
        o[j * 2] = float4(p.transforms[j].warp[0], p.transforms[j].warp[1]);
        o[j * 2 + 1] = float4(p.transforms[j].offset, p.tail);
    }
#endif
}
