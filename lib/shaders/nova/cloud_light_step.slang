// Cloud light cache, pass 2 (clouds.ts "lightCache"): one Jacobi iteration of the diffusion of the multiple scattered light on the grid of
// cloud_light_source.slang. For a medium that only scatters (albedo 1) the mean radiance J of the scattered light follows -div(1/(3 sigma) grad J) =
// sigma S1 (the P1 / diffusion approximation); per cell sum(G (J - Jn)) = V q with the conductance G = A / (3 sigma_face h) of every face, and cells
// next to empty space lose light through an extrapolated boundary (distance h / 2 + 2 / (3 sigma)). The result is kept between frames (a warm start),
// so a few iterations per frame converge while the sky is quiet. J is the source function of the second and every later scattering order.
import nova.common;
import nova.cloudcommon;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<CloudParams>> clouds;
    DescriptorHandle<Texture3D<float4>> setup;
    DescriptorHandle<Texture3D<float4>> previous;
    DescriptorHandle<RWTexture3D<float4>> next;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(4, 4, 4)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= uint(kMsXZ) || id.y >= uint(kMsY) || id.z >= uint(kMsXZ))
        return;
    CloudParams c = p.clouds[0];
    FrameData f = p.frame[0];
    Texture3D<float4> setup = p.setup;
    Texture3D<float4> previous = p.previous;
    RWTexture3D<float4> next = p.next;
    float4 s = setup.Load(int4(id, 0));
    float sigma = s.a;
    if (sigma <= kMsMinSigma)
    {
        next[id] = float4(0, 0, 0, 0);
        return;
    }
    float hx = c.grid.x;
    float hy = (c.layer.y - c.layer.x) / float(kMsY);
    int2 base = msBaseCell(c, f.cameraPosition.xyz);
    int2 w = msWorldCell(base, int2(id.x, id.z));
    float dc = 1.0 / (3.0 * sigma);
    float extrapolate = 2.0 / (3.0 * sigma);
    float sumG = 0.0;
    float3 sumGJ = float3(0, 0, 0);
    [unroll]
    for (int n = 0; n < 6; n++)
    {
        int axis = n >> 1;                       // 0 x, 1 y, 2 z
        int sgn = (n & 1) != 0 ? 1 : -1;
        float h = axis == 1 ? hy : hx;
        float area = axis == 1 ? hx * hx : hx * hy;
        int3 ni = int3(id);
        bool inside = true;
        if (axis == 1)
        {
            ni.y += sgn;
            inside = ni.y >= 0 && ni.y < kMsY;
        }
        else
        {
            int2 wn = w + (axis == 0 ? int2(sgn, 0) : int2(0, sgn));
            inside = wn.x >= base.x && wn.x < base.x + kMsXZ && wn.y >= base.y && wn.y < base.y + kMsXZ;
            ni.x = ((wn.x % kMsXZ) + kMsXZ) % kMsXZ;
            ni.z = ((wn.y % kMsXZ) + kMsXZ) % kMsXZ;
        }
        float sn = 0.0;
        if (inside)
            sn = setup.Load(int4(ni, 0)).a;
        if (sn > kMsMinSigma)
        {
            float g = area / h / (1.5 * (sigma + sn));
            sumG += g;
            sumGJ += g * previous.Load(int4(ni, 0)).rgb;
        }
        else
            sumG += area * dc / (kMsLeak * h + extrapolate);
    }
    float volume = hx * hx * hy;
    next[id] = float4((volume * s.rgb + sumGJ) / sumG, 0.0);
}
