// Built-in present blit: draws a texture over the whole render target with a fullscreen triangle.
struct BlitParams
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<SamplerState> samp;
};
ConstantBuffer<BlitParams> params : register(b0);

struct VsOut
{
    float4 position : SV_Position;
    float2 uv : TEXCOORD0;
};

[shader("vertex")]
VsOut vsMain(uint vertexId : SV_VertexID)
{
    VsOut o;
    float2 uv = float2((vertexId << 1) & 2, vertexId & 2);
    o.position = float4(uv * float2(2, -2) + float2(-1, 1), 0, 1);
    o.uv = uv;
    return o;
}

[shader("pixel")]
float4 psMain(VsOut i) : SV_Target
{
    return params.source.Sample(params.samp, i.uv);
}
