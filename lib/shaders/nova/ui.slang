// User interface batches (lib/nova/ui.ts): the vertices and indices come from RmlUi (24 bytes per vertex: x, y, u, v, rgba8
// premultiplied, homogeneous w; uint32 indices); one draw per batch, vertex pulling by SV_VertexID. The pixel shader outputs un-premultiplied
// colour so that the pipeline's alpha blend (src alpha, 1 - src alpha; alpha: one, 1 - src alpha) leaves premultiplied colour
// in the target. The scissor rectangle is tested in the pixel shader.
import nova.common;

struct Params
{
    DescriptorHandle<ByteAddressBuffer> vertices;
    DescriptorHandle<ByteAddressBuffer> indices;
    DescriptorHandle<Texture2D<float4>> tex;
    DescriptorHandle<SamplerState> samp;
    uint indexStart;
    uint textured;
    uint hasScissor;
    uint linearLight;
    float2 viewport;
    float2 pad2;
    int4 scissor;   // x, y, width, height in pixels
};
ConstantBuffer<Params> p : register(b0);

struct VsOut
{
    float4 position : SV_Position;
    float2 uv : TEXCOORD0;
    float4 color : COLOR0;
};

[shader("vertex")]
VsOut vsMain(uint vertexId : SV_VertexID)
{
    uint index = p.indices.Load((p.indexStart + vertexId) * 4);
    uint o = index * 24;
    float4 a = asfloat(p.vertices.Load4(o));
    uint packed = p.vertices.Load(o + 16);
    VsOut v;
    float w = asfloat(p.vertices.Load(o + 20));
    v.position = float4(a.x / p.viewport.x * 2.0 - w, w - a.y / p.viewport.y * 2.0, 0, w);
    v.uv = a.zw;
    v.color = float4(packed & 0xFF, (packed >> 8) & 0xFF, (packed >> 16) & 0xFF, (packed >> 24) & 0xFF) / 255.0;
    return v;
}

[shader("pixel")]
float4 psMain(VsOut i) : SV_Target
{
    if (p.hasScissor != 0)
    {
        int2 px = int2(i.position.xy);
        if (px.x < p.scissor.x || px.y < p.scissor.y || px.x >= p.scissor.x + p.scissor.z || px.y >= p.scissor.y + p.scissor.w)
            discard;
    }
    float4 c = i.color;
    if (p.textured != 0)
        c *= p.tex.Sample(p.samp, i.uv);
    // c is premultiplied; hand the blender straight colour.
    float3 rgb = c.a > 0.0 ? c.rgb / c.a : float3(0, 0, 0);
    return float4(p.linearLight != 0 ? srgbToLinear(rgb) : rgb, c.a);
}
