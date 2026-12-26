import nova.raysurface;
void probeReflectance(inout RaySurface hit)
{
    hit.s.baseColor = hit.params.rgb;
    hit.s.specularWeight = 0.0;
    hit.s.roughness = 1.0;
}
