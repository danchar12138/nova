import nova.common;
import nova.rcache;
import nova.caustic;
struct Params
{
    DescriptorHandle<RWStructuredBuffer<uint>> keys;
    DescriptorHandle<RWByteAddressBuffer> output;
    uint caustic;
    uint key;
    DescriptorHandle<RWStructuredBuffer<float4>> light;
    DescriptorHandle<RWStructuredBuffer<uint4>> flux;
    DescriptorHandle<RWStructuredBuffer<uint>> mask;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(64,1,1)]
void main(uint3 id : SV_DispatchThreadID)
{
    RcView rc = rcViewFromTable(kRcNone);
    rc.keys = p.keys;
    rc.capacity = 16;
    CausticView ca = causticViewFromTable(kCausticNone);
    ca.keys = p.keys;
    ca.capacity = 16;
    if (p.key == 0)
    {
        FrameData frame = (FrameData)0;
        float3 normal = float3(0,0,1), pos = float3(0.5,0.5,0);
        uint index, key;
        rc.cellSize = ca.cellSize = 1;
        rc.lodDistance = ca.lodDistance = 128;
        // Find a receiver whose first probe wraps from slot 15 to slot 0.
        for (uint i=0; i<128; ++i)
        {
            pos.x = float(i) + 0.5;
            rc.voxel(frame,pos,normal,index,key);
            if (index == 15) break;
        }
        if ((p.caustic & 1) != 0) CausticView.hashOf(CausticView.cellOf(pos,4,1),0,4,16,index,key);
        if (p.caustic == 2 || p.caustic == 3) { p.output.Store(4 * id.x,key); return; }
        float3 value;
        bool ok;
        if (p.caustic != 0)
        {
            ca.data = p.flux; ca.mask = p.mask; ca.maskSize = 16;
            ok = ca.lookup(frame,pos,normal,value) && value.x > 0;
            ok = ok && ca.lookupStochastic(frame,pos,normal,float2(0.5),value) && value.x > 0;
        }
        else
        {
            rc.data = p.light;
            ok = rc.lookup(frame,pos,normal,value) && value.x > 0;
            // A parallel receiver in the same cell must not borrow this light.
            ok = ok && !rc.lookup(frame,pos + normal * 0.125,normal,value);
            ok = ok && rc.lookup(frame,pos + float3(0.125,0.125,-1e-6),normal,value);
            // Oblique coplanar hits must share an entry even across a large change in z.
            float3 slope = float3(0.6,0,0.8);
            float3 origin = float3(-1.5,0.5,0);
            uint a, b, ka, kb;
            rc.voxel(frame,origin,slope,a,ka);
            rc.voxel(frame,origin + float3(0.16,0,-0.12),slope,b,kb);
            ok = ok && a == b && ka == kb;
            rc.voxel(frame,origin - slope * 0.125,slope,b,kb);
            ok = ok && ka != kb;
            ok = ok && !rc.lookupSamples(frame,pos,normal,16,value);
        }
        p.output.Store(4 * id.x, ok ? key : 0);
        return;
    }
    uint slot;
    if (p.caustic != 0) slot = ca.insert(15, p.key);
    else slot = rc.insert(15, p.key);
    p.output.Store(4 * id.x, slot);
}
