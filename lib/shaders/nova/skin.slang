// GPU skinning and morph targets (lib/nova/anim.ts): one thread per vertex reads the bind-pose vertex (16 floats: position 3, normal 3,
// uv0 2, tangent 4, uv1 2, packed joint indices, packed weights), adds up to 8 weighted morph target deltas, blends up to 4 joint
// matrices and writes the deformed vertex. NOVA_SKIN_COLORS uses separate joint data and preserves the two color words.
struct Params
{
    DescriptorHandle<ByteAddressBuffer> src;              // bind pose, 64 bytes per vertex
    DescriptorHandle<RWByteAddressBuffer> dst;            // deformed, 64 bytes per vertex
    DescriptorHandle<RWByteAddressBuffer> prev;           // previous frame's deformed position, 16 bytes per vertex (xyz, w unused)
    DescriptorHandle<StructuredBuffer<float4>> joints;    // 4 float4 (matrix columns) per joint
    DescriptorHandle<StructuredBuffer<float4>> morph;     // per target and vertex: float4 position delta, float4 normal delta
#ifdef NOVA_SKIN_COLORS
    DescriptorHandle<ByteAddressBuffer> skinInputs;        // uint2 per vertex, read only for skinned primitives
#endif
    uint vertexCount;
    uint skinned;                                         // 0: only morph targets
    uint morphCount;                                      // number of active targets in morphIndex / morphWeight (at most 8)
    uint prevMode;                                        // previous positions (motion vectors): 0 = write this frame's position, 1 = write what `dst` held (last frame's), 2 = leave
    uint4 morphIndex0;
    uint4 morphIndex1;
    float4 morphWeight0;
    float4 morphWeight1;
};
ConstantBuffer<Params> p : register(b0);

float4x4 jointMatrix(uint j)
{
    float4 c0 = p.joints[j * 4 + 0];
    float4 c1 = p.joints[j * 4 + 1];
    float4 c2 = p.joints[j * 4 + 2];
    float4 c3 = p.joints[j * 4 + 3];
    return float4x4(float4(c0.x, c1.x, c2.x, c3.x), float4(c0.y, c1.y, c2.y, c3.y), float4(c0.z, c1.z, c2.z, c3.z), float4(c0.w, c1.w, c2.w, c3.w));
}

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    uint v = id.x;
    if (v >= p.vertexCount)
        return;
    float4 q0 = asfloat(p.src.Load4(v * 64 + 0));
    float4 q1 = asfloat(p.src.Load4(v * 64 + 16));
    float4 q2 = asfloat(p.src.Load4(v * 64 + 32));
    float4 q3 = asfloat(p.src.Load4(v * 64 + 48));
    float3 pos = q0.xyz;
    float3 nrm = float3(q0.w, q1.x, q1.y);
    float3 tan = q2.xyz;

    for (uint i = 0; i < p.morphCount; i++)
    {
        uint target = i < 4 ? p.morphIndex0[i] : p.morphIndex1[i - 4];
        float w = i < 4 ? p.morphWeight0[i] : p.morphWeight1[i - 4];
        uint o = (target * p.vertexCount + v) * 2;
        pos += w * p.morph[o].xyz;
        nrm += w * p.morph[o + 1].xyz;
    }

    if (p.skinned != 0)
    {
#ifdef NOVA_SKIN_COLORS
        uint2 packed = p.skinInputs.Load2(v * 8);
        uint ji = packed.x;
        uint wi = packed.y;
#else
        uint ji = asuint(q3.z);
        uint wi = asuint(q3.w);
#endif
        float4x4 m = float4x4(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        for (uint k = 0; k < 4; k++)
        {
            float w = float((wi >> (8 * k)) & 0xFF) * (1.0 / 255.0);
            if (w > 0.0)
                m += jointMatrix((ji >> (8 * k)) & 0xFF) * w;
        }
        pos = mul(m, float4(pos, 1.0)).xyz;
        nrm = normalize(mul((float3x3)m, nrm));
        tan = mul((float3x3)m, tan);   // may be zero (no tangents in the file): no normalize
    }
    else
    {
        nrm = normalize(nrm);
    }

    // Keep last frame's position for the motion vectors (the same thread owns this vertex in both buffers: no hazard).
    if (p.prevMode == 1)
        p.prev.Store4(v * 16, p.dst.Load4(v * 64 + 0) & uint4(0xffffffffu, 0xffffffffu, 0xffffffffu, 0u));
    else if (p.prevMode == 0)
        p.prev.Store4(v * 16, asuint(float4(pos, 0)));
    p.dst.Store4(v * 64 + 0, asuint(float4(pos, nrm.x)));
    p.dst.Store4(v * 64 + 16, asuint(float4(nrm.y, nrm.z, q1.z, q1.w)));
    p.dst.Store4(v * 64 + 32, asuint(float4(tan, q2.w)));
#ifdef NOVA_SKIN_COLORS
    p.dst.Store4(v * 64 + 48, asuint(q3));
#else
    p.dst.Store4(v * 64 + 48, asuint(float4(q3.x, q3.y, 0, 0)));
#endif
}
