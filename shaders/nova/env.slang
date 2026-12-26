// Environment lighting precomputation from an equirectangular HDR map (rgba32f, full mip chain):
//   prefilter:  one dispatch per roughness level, GGX importance sampling with N = V = R (split-sum, Karis 2013)
//   irradiance: cosine-weighted average radiance (E / pi) into a small equirect map
// Direction <-> uv: u = atan2(x, -z) / 2pi + 0.5, v = acos(y) / pi (the middle of the image is the -Z direction, +Y is up).
struct Params
{
    DescriptorHandle<Texture2D<float4>> source;
    DescriptorHandle<SamplerState> samp;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 outputSize;
    uint2 sourceSize;
    float roughness;
    uint sampleCount;
};
ConstantBuffer<Params> p : register(b0);

static const float kPi = 3.14159265358979;

float3 uvToDir(float2 uv)
{
    float phi = (uv.x - 0.5) * 2.0 * kPi;
    float theta = uv.y * kPi;
    float s = sin(theta);
    return float3(sin(phi) * s, cos(theta), -cos(phi) * s);
}

float radicalInverse(uint bits)
{
    bits = (bits << 16u) | (bits >> 16u);
    bits = ((bits & 0x55555555u) << 1u) | ((bits & 0xAAAAAAAAu) >> 1u);
    bits = ((bits & 0x33333333u) << 2u) | ((bits & 0xCCCCCCCCu) >> 2u);
    bits = ((bits & 0x0F0F0F0Fu) << 4u) | ((bits & 0xF0F0F0F0u) >> 4u);
    bits = ((bits & 0x00FF00FFu) << 8u) | ((bits & 0xFF00FF00u) >> 8u);
    return float(bits) * 2.3283064365386963e-10;
}

float sq_(float x) { return x * x; }

float3 sampleSource(float3 d, float lod)
{
    float2 uv = float2(atan2(d.x, -d.z) / (2.0 * kPi) + 0.5, acos(clamp(d.y, -1.0, 1.0)) / kPi);
    return p.source.SampleLevel(p.samp, uv, lod).rgb;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void prefilter(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.outputSize.x || id.y >= p.outputSize.y)
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.outputSize);
    float3 n = uvToDir(uv);
    float3 up = abs(n.y) < 0.999 ? float3(0, 1, 0) : float3(1, 0, 0);
    float3 tx = normalize(cross(up, n));
    float3 ty = cross(n, tx);
    if (p.roughness < 0.001)
    {
        p.output[id.xy] = float4(sampleSource(n, 0.0), 1.0);
        return;
    }
    float alpha = p.roughness * p.roughness;
    float a2 = alpha * alpha;
    float3 sum = float3(0, 0, 0);
    float weight = 0.0;
    float texelSolidAngle = 4.0 * kPi / (float(p.sourceSize.x) * float(p.sourceSize.y));
    for (uint i = 0; i < p.sampleCount; i++)
    {
        float2 xi = float2((float(i) + 0.5) / float(p.sampleCount), radicalInverse(i));
        float cosTheta = sqrt((1.0 - xi.y) / (1.0 + (a2 - 1.0) * xi.y));
        float sinTheta = sqrt(max(1.0 - cosTheta * cosTheta, 0.0));
        float phi = 2.0 * kPi * xi.x;
        float3 h = tx * (sinTheta * cos(phi)) + ty * (sinTheta * sin(phi)) + n * cosTheta;
        float3 l = reflect(-n, h);   // V = N
        float nol = dot(n, l);
        if (nol > 0.0)
        {
            float d = a2 / (kPi * sq_(cosTheta * cosTheta * (a2 - 1.0) + 1.0));
            float pdf = d / 4.0;     // D * NoH / (4 VoH) with N = V
            float sampleSolidAngle = 1.0 / (float(p.sampleCount) * pdf + 1e-6);
            float lod = 0.5 * log2(sampleSolidAngle / texelSolidAngle) + 1.0;
            sum += sampleSource(l, lod) * nol;
            weight += nol;
        }
    }
    p.output[id.xy] = float4(sum / max(weight, 1e-4), 1.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void irradiance(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.outputSize.x || id.y >= p.outputSize.y)
        return;
    float2 uv = (float2(id.xy) + 0.5) / float2(p.outputSize);
    float3 n = uvToDir(uv);
    float3 up = abs(n.y) < 0.999 ? float3(0, 1, 0) : float3(1, 0, 0);
    float3 tx = normalize(cross(up, n));
    float3 ty = cross(n, tx);
    float3 sum = float3(0, 0, 0);
    // Cosine-weighted hemisphere samples; the source is read at a coarse mip so the sum is smooth.
    for (uint i = 0; i < p.sampleCount; i++)
    {
        float2 xi = float2((float(i) + 0.5) / float(p.sampleCount), radicalInverse(i));
        float r = sqrt(xi.y);
        float phi = 2.0 * kPi * xi.x;
        float3 l = tx * (r * cos(phi)) + ty * (r * sin(phi)) + n * sqrt(max(1.0 - xi.y, 0.0));
        sum += sampleSource(l, 5.0);
    }
    p.output[id.xy] = float4(sum / float(p.sampleCount), 1.0);
}
