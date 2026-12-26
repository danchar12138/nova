// Let Slang resolve the project function type. No assumptions about root constant names.
// The pipeline selects vsMain and novaForwardPixel. Inside this include psMain is a callable,
// never a second pixel entry (calling a decorated entry can crash Slang during DXIL generation).
#define shader(stage) ForceInline
#include NOVA_FORWARD_SOURCE
#undef shader
import nova.forward;

ForwardOutput novaOutput(float4 rgba, VsOut v) { return {rgba, forwardMotion(v, rgba.a)}; }

ForwardOutput novaShade(functype(VsOut) -> float4 fn, VsOut v, bool front) { return novaOutput(fn(v), v); }
ForwardOutput novaShade(functype(VsOut, bool) -> float4 fn, VsOut v, bool front) { return novaOutput(fn(v, front), v); }
ForwardOutput novaShade(functype(VsOut) -> ForwardOutput fn, VsOut v, bool front) { return fn(v); }
ForwardOutput novaShade(functype(VsOut, bool) -> ForwardOutput fn, VsOut v, bool front) { return fn(v, front); }

[shader("pixel")]
ForwardOutput novaForwardPixel(VsOut v, bool front : SV_IsFrontFace)
{
    return novaShade(psMain, v, front);
}
