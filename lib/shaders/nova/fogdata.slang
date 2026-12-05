// nova/fogdata: layout and helpers of the volumetric fog (lib/nova/render/fog.ts). The volume is a grid in the camera frustum (froxels):
// x, y cover the screen, z slices the view depth exponentially from `near` to `far`.
import nova.common;

struct FogParams
{
    float4 medium;     // x = density at the base height (1/m), y = height falloff (1/m), z = base height (m), w = Henyey-Greenstein anisotropy g
    float4 albedo;     // rgb = single scattering albedo of the global fog, w = ambient light scale
    float4 range;      // x = near (m), y = far (m), z = number of local volumes, w = sun light scale
    float4 jitter;     // xyz = sample offset inside the voxel (0..1), w = weight of the new sample (1 = ignore the history)
    float4 view;       // xy = focal scale of the projection, z = 1: fog covers the sky, w = unused
    float4 size;       // xyz = froxel grid size, w = unused
};

struct FogVolumeData
{
    float4 row0;           // world -> unit space (the volume is the cube or sphere of radius 1): x = dot(row0, float4(p, 1))
    float4 row1;
    float4 row2;
    float4 colorDensity;   // rgb = scattering color (albedo), w = extinction (1/m)
    float4 shape;          // x = 0 box, 1 ellipsoid; y = edge softness (fraction of the half extent)
};

float fogSliceDepth(FogParams f, float w)
{
    return f.range.x * pow(f.range.y / f.range.x, w);
}

float fogDepthToSlice(FogParams f, float depth)
{
    return log(max(depth, f.range.x) / f.range.x) / log(f.range.y / f.range.x);
}

// View space ray (z = -1) of the uv (0..1, y down).
float3 fogViewRay(float2 uv, float2 focal)
{
    return float3((uv.x * 2.0 - 1.0) / focal.x, (1.0 - uv.y * 2.0) / focal.y, -1.0);
}
