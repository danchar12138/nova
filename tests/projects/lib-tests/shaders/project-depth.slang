import nova.common;

struct Params
{
    float4x4 clipFromWorld;
    DescriptorHandle<ByteAddressBuffer> vertices;
    DescriptorHandle<ByteAddressBuffer> indices;
    DescriptorHandle<ByteAddressBuffer> displacement;
};
ConstantBuffer<Params> p : register(b0);

[shader("vertex")]
float4 vsMain(uint id : SV_VertexID) : SV_Position
{
    ByteAddressBuffer indices = p.indices;
    uint index = indices.Load(4 * id);
    Vertex vertex = loadVertex(p.vertices, index);
    ByteAddressBuffer shift = p.displacement;
    vertex.position.x += asfloat(shift.Load(4 * index));
    return mul(p.clipFromWorld, float4(vertex.position, 1));
}

[shader("pixel")]
void psMain() {}
