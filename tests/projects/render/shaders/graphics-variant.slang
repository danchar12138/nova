// Numeric test for project-defined vertex and pixel macros, not a built-in material.
import nova.forward;
#ifndef LEVEL
#define LEVEL 1
#endif
#ifdef NOVA_INDEPENDENT_METALNESS_MAP
#error Project shaders must opt into built-in material definitions explicitly.
#endif
struct Params { ForwardParams engine; };
ConstantBuffer<Params> p : register(b0);
[shader("vertex")]
VsOut vsMain(uint id : SV_VertexID)
{
    VsOut v = forwardVertex(p.engine, id);
#ifdef SHIFT_X
    v.world.x += SHIFT_X;
    v.position = mul(p.engine.frame[0].viewProj, float4(v.world, 1.0));
#endif
    v.color.x = float(LEVEL);
    return v;
}
[shader("pixel")]
float4 psMain(VsOut v) : SV_Target
{
    return float4(v.color.x, float(LEVEL) * 2, 0, 1);
}
