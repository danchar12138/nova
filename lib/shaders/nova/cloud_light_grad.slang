// Cloud light cache, pass 3 (clouds.ts "lightCache"): the direction of the diffusion's flux. In the diffusion approximation the multiple scattered
// light moves down the gradient of the mean radiance J (flux F = -(1/(3 sigma)) grad J), so the radiance leaving a cell toward the eye is not J
// but J (1 + R . d) with R = k grad J / (sigma J) (d: the direction of the view ray, k the strength) and the march looks it up. Two vectors per cell:
// the sun channel (x of the light cache) and the sky and ground channels together (y + z). They are written to two rgba16f grids (xyz).
import nova.common;
import nova.cloudcommon;

struct Params
{
    DescriptorHandle<StructuredBuffer<CloudParams>> clouds;
    DescriptorHandle<Texture3D<float4>> setup;
    DescriptorHandle<Texture3D<float4>> light;
    DescriptorHandle<RWTexture3D<float4>> dirSun;
    DescriptorHandle<RWTexture3D<float4>> dirEnv;
};
ConstantBuffer<Params> p : register(b0);

static const float kMaxR = 1.5;

float2 lightAt(Texture3D<float4> light, int3 i)
{
    float3 j = light.Load(int4(i, 0)).rgb;
    return float2(j.x, j.y + j.z);
}

[shader("compute")]
[numthreads(4, 4, 4)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= uint(kMsXZ) || id.y >= uint(kMsY) || id.z >= uint(kMsXZ))
        return;
    CloudParams c = p.clouds[0];
    Texture3D<float4> setup = p.setup;
    Texture3D<float4> light = p.light;
    RWTexture3D<float4> outSun = p.dirSun;
    RWTexture3D<float4> outEnv = p.dirEnv;
    float sigma = setup.Load(int4(id, 0)).a;
    float k = c.grid2.z;
    if (sigma <= kMsMinSigma)
    {
        outSun[id] = float4(0, 0, 0, 0);
        outEnv[id] = float4(0, 0, 0, 0);
        return;
    }
    float hx = c.grid.x;
    float hy = (c.layer.y - c.layer.x) / float(kMsY);
    int3 i = int3(id);
    int xm = (i.x + kMsXZ - 1) % kMsXZ, xp = (i.x + 1) % kMsXZ;
    int zm = (i.z + kMsXZ - 1) % kMsXZ, zp = (i.z + 1) % kMsXZ;
    int ym = max(i.y - 1, 0), yp = min(i.y + 1, kMsY - 1);
    float2 j0 = lightAt(light, i);
    float2 gx = (lightAt(light, int3(xp, i.y, i.z)) - lightAt(light, int3(xm, i.y, i.z))) / (2.0 * hx);
    float2 gy = (lightAt(light, int3(i.x, yp, i.z)) - lightAt(light, int3(i.x, ym, i.z))) / (float(yp - ym) * hy);
    float2 gz = (lightAt(light, int3(i.x, i.y, zp)) - lightAt(light, int3(i.x, i.y, zm))) / (2.0 * hx);
    float3 rs = k * float3(gx.x, gy.x, gz.x) / (sigma * max(j0.x, 1e-9));
    float3 re = k * float3(gx.y, gy.y, gz.y) / (sigma * max(j0.y, 1e-9));
    float ls = length(rs), le = length(re);
    if (ls > kMaxR) rs *= kMaxR / ls;
    if (le > kMaxR) re *= kMaxR / le;
    outSun[id] = float4(rs, 0);
    outEnv[id] = float4(re, 0);
}
