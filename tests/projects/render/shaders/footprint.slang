import nova.footprint;
import nova.mediumintegral;
struct Params { DescriptorHandle<RWTexture2D<float4>> output; };
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8,1,1)]
void main(uint3 id : SV_DispatchThreadID)
{
    float phase = (float(id.x) + 0.5) / 8.0 - 1.0;
    float4 a = mediumSegment(float3(0.2,0.1,0.3), 0.2, 2.0);
    float4 b = mediumSegment(float3(0.2,0.1,0.3), 0.2, 3.0);
    float4 combined = composeMedium(a,b);
    float3 profile = float3(0.2,0.4,3.0);
    float dy = (float(id.x)-3.0) / 4.0;
    float start = 3.0 - dy*4.0;
    float3 light = float3(0.7,0.3,0.1);
    float4 path = heightFogSegment(light,profile,start,dy,8.0);
    float4 front = heightFogSegment(light,profile,start,dy,3.0);
    float4 back = heightFogSegment(light,profile,start+dy*3.0,dy,5.0);
    p.output[uint2(id.x,3)] = float4(path.x,path.a,composeMedium(front,back).a,
        heightFogSegment(light,profile,start+dy*8.0,-dy,8.0).a);
    p.output[uint2(id.x,4)] = float4(heightFogSegment(light,float3(0.01,0,0),0,dy,100.0).a,
        heightFogSegment(light,float3(0,1,0),0,dy,100.0).a,
        heightFogSegment(light,profile,3.0,dy,0.0).a,
        heightFogSegment(light,float3(1e-8,0,0),0,dy,1.0).x * 1e8);
    uint seed = cellSeed(int2(int(id.x), -5), 700u);
    float local = phase + 1.0;
    p.output[uint2(id.x,2)] = float4(intervalCoverage(local,0.0,0.5,0.6) + intervalCoverage(local,0.5,1.0,0.6),
        intervalCoverage(local,0.0,1.0,0.6),intervalCoverage(0.5,0.5,0.75,0.0),intervalCoverage(0.75,0.5,0.75,0.0));
    p.output[id.xy] = float4(periodicCoverage(phase,0.125,0.375,0.35),
                             periodicCoverage(phase,0.125,0.375,3.0),combined.x,combined.a);
    p.output[uint2(id.x,1)] = float4(filteredRoughness(0.2,0,0),filteredRoughness(0.2,float3(0.2,0,0),0),
                                    keepCoverage(seed,0.0) ? 1 : 0, keepCoverage(seed,1.0) ? 1 : 0);
}
