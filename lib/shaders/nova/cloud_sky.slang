// The sky bands and ground light are uniform across the cloud layer for a frame.
import nova.common;
import nova.envlight;
import nova.cloudcommon;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<CloudParams>> clouds;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<RWStructuredBuffer<CloudSky>> output;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(1, 1, 1)]
void main()
{
    FrameData f = p.frame[0];
    p.output[0] = cloudSkyPrepare(p.clouds[0], f, p.env[0], f.sunDirection.xyz);
}
