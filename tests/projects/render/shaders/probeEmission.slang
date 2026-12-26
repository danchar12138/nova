// Spatial and orientation probe, not a project preset.
import nova.raysurface;
#ifdef LEVEL
#error Forward-only macros leaked into a ray pipeline.
#endif
void probeEmit(inout RaySurface hit)
{
    // Black emitter: no diffuse or glossy return paths through the test mirror.
    hit.s.baseColor = float3(0.0);
    hit.s.specularWeight = 0.0;
    hit.s.emission = hit.params.rgb * (hit.uv.x < 0.5 ? hit.params.w : 1.0);
    if (abs(dot(hit.tangent, hit.bitangent)) > 0.001 || dot(hit.viewDir, hit.s.geometricNormal) <= 0.0)
        hit.s.emission = float3(99, 99, 99);
}
