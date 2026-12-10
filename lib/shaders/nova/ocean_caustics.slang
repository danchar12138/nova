// Geometric caustics cast by the FFT ocean onto submerged receivers. For each periodic seabed sample and depth slice,
// backtrace the refracted solar ray to the water surface and evaluate the Jacobian of the surface-to-receiver map.
import nova.common;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<Texture2D<float4>> slope0;
    DescriptorHandle<Texture2D<float4>> slope1;
    DescriptorHandle<SamplerState> samp;
    DescriptorHandle<RWTexture3D<float4>> output;
    float patch0;
    float patch1;
    float waveScale;
    uint n;
};
ConstantBuffer<Params> p : register(b0);

static const float kIor = 1.0 / 1.33;
static const float kSunFloor = 0.05;

float2 waveSlope(float2 xz)
{
    float2 a = p.slope0.SampleLevel(p.samp, xz / p.patch0, 0).xy;
    float2 b = p.slope1.SampleLevel(p.samp, xz / p.patch1, 0).xy;
    return (a + b) * p.waveScale;
}

float3 refractedSun(float2 xz, float3 sun)
{
    float2 sl = waveSlope(xz);
    float3 n = normalize(float3(-sl.x, 1.0, -sl.y));
    return refract(-sun, n, kIor);
}

float2 landing(float2 entry, float depth, float3 sun)
{
    float3 d = refractedSun(entry, sun);
    return entry + d.xz * (depth / max(-d.y, kSunFloor));
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.n || id.y >= p.n || id.z >= 8u)
        return;
    FrameData f = p.frame[0];
    float3 sun = normalize(f.sunDirection.xyz);
    if (sun.y <= 0.0)
    {
        p.output[id] = float4(0, 0, 0, 1);
        return;
    }
    // Log-spaced receiver depths (0, 1, 2, 4, 8, 16, 32, 64 metres), one slice per octave.
    float depth = id.z == 0u ? 0.0 : exp2(float(id.z) - 1.0);
    float2 receiver = ((float2(id.xy) + 0.5) / float(p.n) - 0.5) * p.patch0;
    float2 entry = receiver;
    [unroll]
    for (int i = 0; i < 4; ++i)
    {
        float3 rd = refractedSun(entry, sun);
        entry = receiver - rd.xz * (depth / max(-rd.y, kSunFloor));
    }

    float eps = p.patch0 / float(p.n);
    float2 dx = landing(entry + float2(eps, 0), depth, sun) - landing(entry - float2(eps, 0), depth, sun);
    float2 dz = landing(entry + float2(0, eps), depth, sun) - landing(entry - float2(0, eps), depth, sun);
    float jacobian = (dx.x * dz.y - dx.y * dz.x) / max(4.0 * eps * eps, 1e-6);
    float2 sl = waveSlope(entry);
    float3 n = normalize(float3(-sl.x, 1.0, -sl.y));
    float incidence = dot(n, sun) / max(n.y * sun.y, 1e-4);
    // Fresnel transmission is close to one for water; the normalized Jacobian supplies focusing and caustic shadows.
    float focus = saturate(incidence * 0.98 / max(abs(jacobian), 0.08));
    p.output[id] = float4(focus, 0, 0, 1);
}
