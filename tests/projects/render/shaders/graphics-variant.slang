// Numeric test for project-defined vertex and pixel macros, not a built-in material.
import nova.forward;
#ifndef LEVEL
#define LEVEL 1
#endif
#ifdef NOVA_INDEPENDENT_METALNESS_MAP
#error Project shaders must opt into built-in material definitions explicitly.
#endif
#ifdef COUNT_CALLS
struct MaterialParams { DescriptorHandle<RWStructuredBuffer<uint>> calls; };
struct Params { ForwardParams engine; MaterialParams material; };
#else
struct Params { ForwardParams engine; };
#endif
ConstantBuffer<Params> p : register(b0);
[shader("vertex")]
VsOut vsMain(uint id : SV_VertexID)
{
    VsOut v = forwardVertex(p.engine, id);
#ifdef SHIFT_X
    v.world.x += SHIFT_X;
    v.position = mul(p.engine.frame[0].viewProj, float4(v.world, 1.0));
    v.prevClip += mul(p.engine.frame[0].prevViewProj, float4(SHIFT_X, 0, 0, 0));
#endif
    v.color.x = float(LEVEL);
    return v;
}
[shader("pixel")]
#ifdef EXPLICIT
ForwardOutput psMain(VsOut v, bool front : SV_IsFrontFace)
{
    return {float4(1, 2, 0, 0.25), float4(-0.125, 0.0625, 0, 0.75)};
}
#elif defined(CLIP)
float4 psMain(VsOut v, bool front : SV_IsFrontFace) : SV_Target
{
    if (v.position.x < 16 || !front) discard;
    return float4(1, 2, 0, ALPHA);
}
#else
float4 psMain(VsOut v) : SV_Target
{
#ifdef COUNT_CALLS
    if (all(uint2(v.position.xy) == uint2(16, 16))) InterlockedAdd(p.material.calls[0], 1u);
#endif
    return float4(v.color.x, float(LEVEL) * 2, 0, 1);
}
#endif
