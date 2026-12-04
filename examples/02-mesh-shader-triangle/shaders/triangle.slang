// A single triangle drawn with the mesh shader pipeline (no vertex buffers): the mesh shader emits the three
// vertices, the pixel shader interpolates their colors. The triangle spins with `time`.
struct Params
{
    float time;
    float aspect;  // width / height of the render target
};
ConstantBuffer<Params> p : register(b0);

struct VertexOut
{
    float4 position : SV_Position;
    float3 color : COLOR0;
};

[shader("mesh")]
[numthreads(3, 1, 1)]
[outputtopology("triangle")]
void meshMain(uint tid : SV_GroupIndex, out vertices VertexOut verts[3], out indices uint3 tris[1])
{
    SetMeshOutputCounts(3, 1);
    float angle = p.time + float(tid) * 2.0943951;  // 120 degrees apart
    float2 pos = float2(cos(angle), sin(angle)) * 0.6;
    verts[tid].position = float4(pos.x / p.aspect, pos.y, 0.0, 1.0);
    float3 colors[3] = { float3(1, 0, 0), float3(0, 1, 0), float3(0, 0, 1) };
    verts[tid].color = colors[tid];
    if (tid == 0)
        tris[0] = uint3(0, 1, 2);
}

[shader("pixel")]
float4 pixelMain(VertexOut input) : SV_Target
{
    return float4(input.color, 1.0);
}
