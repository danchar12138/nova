// Project module ABI. No scene imports: rtscene imports the project, never the reverse.
import nova.pbr;

struct RaySurface
{
    Surface s;          // write opaque standard BSDF inputs and/or linear emission (nit)
    float4 params;      // per-material float4, project-defined units
    float3 position;    // world, metres
    float3 viewDir;     // toward the previous vertex, world unit vector
    float3 tangent;
    float3 bitangent;
    float2 uv;
    float4 color;       // interpolated vertex color
    uint instance;
    uint primitive;
    bool fromInside;
};
