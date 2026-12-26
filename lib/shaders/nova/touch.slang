// Does nothing: dispatching it with a buffer as a plain (read) parameter makes the GPU layer transition that buffer to a shader
// resource, which the bindless draw passes need after a compute pass wrote it (used after GPU skinning).
struct Params
{
    DescriptorHandle<StructuredBuffer<uint>> buffer;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
}
