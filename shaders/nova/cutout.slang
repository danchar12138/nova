// Original indices and the posed shading stream remain authoritative. The last
// quarter of the output buffer (one float per vertex) stores stable bounds.
struct Params
{
    DescriptorHandle<ByteAddressBuffer> vertices;
    DescriptorHandle<ByteAddressBuffer> indices;
    DescriptorHandle<RWByteAddressBuffer> output;
    uint base, end, triangles;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(128, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    uint tri = p.base + id.x;
    if (tri >= p.end) return;
    uint3 indices = p.indices.Load3(tri * 12u);
    float3 a = asfloat(p.vertices.Load3(indices.x * 64u));
    float3 b = asfloat(p.vertices.Load3(indices.y * 64u));
    float3 c = asfloat(p.vertices.Load3(indices.z * 64u));
    float3 lower = asfloat(p.output.Load3(p.triangles * 36u + tri * 12u));
    float scale = 1.0 - lower.x - lower.y - lower.z;
    float3 shift = a * lower.x + b * lower.y + c * lower.z;
    p.output.Store3(tri * 36u, asuint(shift + scale * a));
    p.output.Store3(tri * 36u + 12u, asuint(shift + scale * b));
    p.output.Store3(tri * 36u + 24u, asuint(shift + scale * c));
}
