// Generates the DFG table used by nova.pbr: x = n.v, y = perceptual roughness; rg = (A, B) of the split-sum
// F0 * A + B (Karis 2013) integrated with GGX importance sampling and the height-correlated Smith visibility.
struct Params
{
    DescriptorHandle<RWTexture2D<float4>> output;
    uint size;
};
ConstantBuffer<Params> p : register(b0);

static const float kPi = 3.14159265358979;

float radicalInverse(uint bits)
{
    bits = (bits << 16u) | (bits >> 16u);
    bits = ((bits & 0x55555555u) << 1u) | ((bits & 0xAAAAAAAAu) >> 1u);
    bits = ((bits & 0x33333333u) << 2u) | ((bits & 0xCCCCCCCCu) >> 2u);
    bits = ((bits & 0x0F0F0F0Fu) << 4u) | ((bits & 0xF0F0F0F0u) >> 4u);
    bits = ((bits & 0x00FF00FFu) << 8u) | ((bits & 0xFF00FF00u) >> 8u);
    return float(bits) * 2.3283064365386963e-10;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size || id.y >= p.size)
        return;
    float nov = (float(id.x) + 0.5) / float(p.size);
    float roughness = max((float(id.y) + 0.5) / float(p.size), 0.02);
    float alpha = roughness * roughness;
    float a2 = alpha * alpha;
    float3 v = float3(sqrt(1.0 - nov * nov), 0.0, nov);
    float A = 0.0;
    float B = 0.0;
    const uint kSamples = 1024;
    for (uint i = 0; i < kSamples; i++)
    {
        float2 xi = float2((float(i) + 0.5) / float(kSamples), radicalInverse(i));
        float phi = 2.0 * kPi * xi.x;
        float cosTheta = sqrt((1.0 - xi.y) / (1.0 + (a2 - 1.0) * xi.y));
        float sinTheta = sqrt(1.0 - cosTheta * cosTheta);
        float3 h = float3(sinTheta * cos(phi), sinTheta * sin(phi), cosTheta);
        float3 l = 2.0 * dot(v, h) * h - v;
        float nol = saturate(l.z);
        float noh = saturate(h.z);
        float voh = saturate(dot(v, h));
        if (nol > 0.0)
        {
            float gv = nol * sqrt(nov * nov * (1.0 - a2) + a2);
            float gl = nov * sqrt(nol * nol * (1.0 - a2) + a2);
            float vis = 0.5 / max(gv + gl, 1e-6);
            float visPdf = vis * 4.0 * voh * nol / max(noh, 1e-6);   // G_vis * (4 VoH NoL / NoH)
            float fc = pow(1.0 - voh, 5.0);
            A += (1.0 - fc) * visPdf;
            B += fc * visPdf;
        }
    }
    // z: directional albedo of the Charlie fuzz lobe (nova/pbr D_Charlie, V_Neubelt) with cosine weighted samples; its alpha is the table's
    // roughness axis (clamped to 0.1..1 like sheenAlphaOf).
    float sheenAlpha = clamp(roughness, 0.1, 1.0);
    float invA = 1.0 / sheenAlpha;
    float es = 0.0;
    for (uint j = 0; j < kSamples; j++)
    {
        float2 xi = float2((float(j) + 0.5) / float(kSamples), radicalInverse(j));
        float r = sqrt(xi.x);
        float phi = 2.0 * kPi * xi.y;
        float3 l = float3(r * cos(phi), r * sin(phi), sqrt(max(0.0, 1.0 - xi.x)));
        float3 hv = normalize(v + l);
        float sin2h = max(1.0 - hv.z * hv.z, 0.0078125);
        float d = (2.0 + invA) * pow(sin2h, invA * 0.5) / (2.0 * kPi);
        float vis = 1.0 / (4.0 * (l.z + nov - l.z * nov));
        es += d * vis * kPi;
    }
    p.output[id.xy] = float4(A / float(kSamples), B / float(kSamples), min(es / float(kSamples), 1.0), 1);
}
