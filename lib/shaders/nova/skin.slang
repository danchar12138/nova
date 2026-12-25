// One thread per vertex. Bind-pose words 14 and 15 always belong to color.
struct Params
{
    DescriptorHandle<ByteAddressBuffer> src;              // bind pose, 64 bytes per vertex
    DescriptorHandle<RWByteAddressBuffer> dst;            // deformed, 64 bytes per vertex
    DescriptorHandle<RWByteAddressBuffer> prev;           // previous frame's deformed position, 16 bytes per vertex (xyz, w unused)
    DescriptorHandle<StructuredBuffer<float4>> joints;    // 4 float4 (matrix columns) per joint
    DescriptorHandle<StructuredBuffer<float4>> morph;     // per target and vertex: float4 position delta, float4 normal delta
    DescriptorHandle<ByteAddressBuffer> skinInputs; // vertexCount+1 uint offsets, then uint joint IDs, then float weights
    uint vertexCount;
    uint skinned;                                         // 0: only morph targets
    uint morphCount;                                      // number of nonzero target weights
    uint prevMode;                                        // previous positions (motion vectors): 0 = write this frame's position, 1 = write what `dst` held (last frame's), 2 = leave
    DescriptorHandle<ByteAddressBuffer> activeMorphs;     // uint target index, float weight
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
        uint2 active = p.activeMorphs.Load2(i * 8);
        uint target = active.x;
        float w = asfloat(active.y);
        uint o = (target * p.vertexCount + v) * 2;
        pos += w * p.morph[o].xyz;
        nrm += w * p.morph[o + 1].xyz;
    }

    if (p.skinned != 0)
    {
        uint2 range = p.skinInputs.Load2(v * 4);
        uint jointsStart = p.vertexCount + 1;
        uint weightsStart = jointsStart + p.skinInputs.Load(p.vertexCount * 4);
        float4x4 m = (float4x4)0;
        for (uint k = range.x; k < range.y; k++)
        {
            float w = asfloat(p.skinInputs.Load((weightsStart + k) * 4));
            if (w > 0.0) m += jointMatrix(p.skinInputs.Load((jointsStart + k) * 4)) * w;
        }
        pos = mul(m, float4(pos, 1.0)).xyz;
        float3x3 linear = (float3x3)m;
        float3x3 cofactor = float3x3(cross(linear[1], linear[2]), cross(linear[2], linear[0]), cross(linear[0], linear[1]));
        float orientation = dot(linear[0], cofactor[0]) < 0.0 ? -1.0 : 1.0;
        nrm = mul(cofactor, nrm) * orientation;
        tan = mul(linear, tan);
        q2.w *= orientation;
    }
    nrm = any(nrm != 0.0) ? normalize(nrm) : float3(0);

    // Keep last frame's position for the motion vectors (the same thread owns this vertex in both buffers: no hazard).
    if (p.prevMode == 1)
        p.prev.Store4(v * 16, p.dst.Load4(v * 64 + 0) & uint4(0xffffffffu, 0xffffffffu, 0xffffffffu, 0u));
    else if (p.prevMode == 0)
        p.prev.Store4(v * 16, asuint(float4(pos, 0)));
    p.dst.Store4(v * 64 + 0, asuint(float4(pos, nrm.x)));
    p.dst.Store4(v * 64 + 16, asuint(float4(nrm.y, nrm.z, q1.z, q1.w)));
    p.dst.Store4(v * 64 + 32, asuint(float4(tan, q2.w)));
    p.dst.Store4(v * 64 + 48, asuint(q3));
}
