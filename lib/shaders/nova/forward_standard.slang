// Forward pass entry points for the engine's own materials (transparent MeshStandardMaterial / MeshBasicMaterial).
import nova.forward;

struct Params
{
    ForwardParams engine;
};
ConstantBuffer<Params> p : register(b0);

[shader("vertex")]
VsOut vsMain(uint vertexId : SV_VertexID)
{
    return forwardVertex(p.engine, vertexId);
}

[shader("pixel")]
float4 psMain(VsOut i, bool frontFace : SV_IsFrontFace) : SV_Target
{
    StandardMaterial m;
    return forwardPixel(p.engine, m, i, frontFace);
}
