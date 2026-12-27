struct Params
{
    DescriptorHandle<RWStructuredBuffer<uint>> output;
#ifdef LARGE_BUFFER
    DescriptorHandle<StructuredBuffer<uint>> source;
#else
    uint2 padding;
    uint4 values[ROWS];
#endif
};
ConstantBuffer<Params> p : register(b0);

[numthreads(1, 1, 1)]
void main()
{
    RWStructuredBuffer<uint> result = p.output;
#ifdef LARGE_BUFFER
    StructuredBuffer<uint> data = p.source;
    result[0] = data[0] + data[35];
#else
    result[0] = p.values[0].x + p.values[ROWS - 1].w;
#endif
}

#ifndef LARGE_BUFFER
[shader("vertex")]
float4 vsMain(uint id : SV_VertexID) : SV_Position
{
    return float4(float(id), 0, 0, 1);
}

[shader("pixel")]
float4 psMain() : SV_Target
{
    return float4(p.values[ROWS - 1]);
}
#endif
