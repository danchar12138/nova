// Cloud light cache, pass 1 (clouds.ts "lightCache"): for every cell of the grid around the camera the mean extinction (1/m) and the energy the single
// scattered light injects into the multiple scattering: q = sigma * S1, where S1 is the isotropic mean of the first order source function. Three
// independent channels, each a scalar (the march multiplies the colour back in): x the sun (through the layer, per unit sun radiance), y the sky light
// and z the light of the ground (luminance, attenuated up to the top and down to the base of the layer as in cloudAmbient). a = sigma. The diffusion
// pass (cloud_light_step.slang) spreads all three.
import nova.common;
import nova.envlight;
import nova.cloudcommon;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<CloudParams>> clouds;
    DescriptorHandle<Texture3D<float4>> shapeTex;
    DescriptorHandle<Texture3D<float4>> detailTex;
    DescriptorHandle<Texture2D<float4>> weatherTex;
    DescriptorHandle<StructuredBuffer<CloudSky>> sky;
    DescriptorHandle<SamplerState> samp;   // linear, repeat
    DescriptorHandle<RWTexture3D<float4>> setup;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(4, 4, 4)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= uint(kMsXZ) || id.y >= uint(kMsY) || id.z >= uint(kMsXZ))
        return;
    CloudParams c = p.clouds[0];
    CloudTex tex;
    tex.shape = p.shapeTex; tex.detail = p.detailTex; tex.weather = p.weatherTex; tex.samp = p.samp;
    FrameData f = p.frame[0];
    float3 sunDir = f.sunDirection.xyz;
    float hx = c.grid.x;
    float hy = (c.layer.y - c.layer.x) / float(kMsY);
    int2 w = msWorldCell(msBaseCell(c, f.cameraPosition.xyz), int2(id.x, id.z));
    float3 pos = float3((float(w.x) + 0.5) * hx, c.layer.x + (float(id.y) + 0.5) * hy, (float(w.y) + 0.5) * hx);
    // Mean extinction of the cell: eight taps of the density without the erosion.
    float sigma = 0.0;
    for (int k = 0; k < 8; k++)
    {
        float3 o = float3((k & 1) != 0 ? 0.25 : -0.25, (k & 2) != 0 ? 0.25 : -0.25, (k & 4) != 0 ? 0.25 : -0.25);
        sigma += cloudDensity(c, tex, pos + o * float3(hx, hy, hx), false);
    }
    sigma *= 0.125 * c.layer.w;
    float3 q = float3(0, 0, 0);
    if (sigma > kMsMinSigma)
    {
        float sun = 0.0;
        if (sunDir.y > 0.0)
            sun = exp(-cloudSunDepth(c, tex, pos, sunDir, int(c.march.y))) / 12.566370614;
        q.x = sigma * sun;
        if (c.grid2.x > 0.0)
        {
            CloudSky sky = p.sky[0];
            float3 skyL, groundL;
            CloudParams cs = c;
            cs.amb.y = c.grid2.w;
            cloudAmbientParts(cs, tex, sky, pos, 0.0, skyL, groundL);
            q.yz = sigma * float2(dot(skyL, kLum), dot(groundL, kLum));
        }
    }
    RWTexture3D<float4> o = p.setup;
    o[id] = float4(q, sigma);
}
