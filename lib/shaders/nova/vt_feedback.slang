// Virtual texture feedback (Q9, ADR 0032): every 4th pixel in each direction (a different one each frame) looks up its triangle in the visibility
// buffer, rebuilds the uv and its screen space derivatives like the material resolve, and marks the page each virtual texture slot of its material
// needs at the mip level the hardware would pick. nova/vt_compact collects the marks; lib/nova/render/vtex.ts streams the pages in.
import nova.common;
import nova.envlight;
import nova.vgeo;
import nova.surface;
import nova.vtex;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<Texture2D<uint2>> visibility;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<RWStructuredBuffer<uint>> feedback;
    DescriptorHandle<RWStructuredBuffer<uint>> stats;   // the list buffer of nova/vt_compact: the counters sit at statsBase
    uint statsBase;
    uint2 size;
    uint frameIndex;
    uint step;   // pixels between two samples (power of two)
    uint table;  // heap index of the virtual texture table of the system this pass feeds: slots of other systems are skipped
};
ConstantBuffer<Params> p : register(b0);

[numthreads(8, 8, 1)]
void main(uint3 tid : SV_DispatchThreadID)
{
    uint seed = p.frameIndex * 2654435761u;
    uint2 jitter = uint2((seed >> 7) & (p.step - 1u), (seed >> 13) & (p.step - 1u));
    uint2 id = tid.xy * p.step + jitter;
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    uint2 vis = p.visibility.Load(int3(id, 0));
    if (vis.x == 0)
        return;
    FrameData f = p.frame[0];
    float2 pixelNdc = (float2(id) + 0.5) * f.screen.zw * float2(2, -2) + float2(-1, 1);
    InstanceData inst;
    Vertex v0, v1, v2;
    if ((vis.x & 0x80000000u) != 0)
    {
        vgFetchTriangle(p.env[0].virtualGeometry, vis.x, vis.y, inst, v0, v1, v2);
    }
    else
    {
        inst = p.instances[vis.x - 1];
        ByteAddressBuffer vbuf = rawBuffer(inst.vertexBuffer);
        ByteAddressBuffer ibuf = rawBuffer(inst.indexBuffer);
        uint3 idx = ibuf.Load3(vis.y * 12);
        v0 = loadVertex(vbuf, idx.x);
        v1 = loadVertex(vbuf, idx.y);
        v2 = loadVertex(vbuf, idx.z);
    }
    MaterialData m = p.materials[inst.material];
    bool anyVirtual = false;
    [unroll] for (uint s = 0; s < 5; ++s)
        anyVirtual = anyVirtual || (vtIsVirtual(m.tex[s]) && m.sampler[s] == p.table);
    bool separate = matUsesSeparateMetalness(m);
    MaterialData metal = m;
    if (separate) metal = matMetalnessData(m);
    bool requestMetal = separate && vtIsVirtual(metal.tex[kTexMetalRough]) && metal.sampler[kTexMetalRough] == p.table;
    if (!anyVirtual && !requestMetal)
        return;
    float3 w0 = mul(inst.world, float4(v0.position, 1)).xyz;
    float3 w1 = mul(inst.world, float4(v1.position, 1)).xyz;
    float3 w2 = mul(inst.world, float4(v2.position, 1)).xyz;
    float4 c0 = mul(f.viewProj, float4(w0, 1));
    float4 c1 = mul(f.viewProj, float4(w1, 1));
    float4 c2 = mul(f.viewProj, float4(w2, 1));
    Barycentrics bary = computeBarycentrics(c0, c1, c2, pixelNdc, f.screen.zw * float2(2, -2));
    float4 uv = float4(interp2(v0.uv0, v1.uv0, v2.uv0, bary.lambda), interp2(v0.uv1, v1.uv1, v2.uv1, bary.lambda));
    float4 duvdx = float4(interp2(v0.uv0, v1.uv0, v2.uv0, bary.ddx), interp2(v0.uv1, v1.uv1, v2.uv1, bary.ddx)) * f.ambientGround.w;
    float4 duvdy = float4(interp2(v0.uv0, v1.uv0, v2.uv0, bary.ddy), interp2(v0.uv1, v1.uv1, v2.uv1, bary.ddy)) * f.ambientGround.w;
    if (requestMetal)
        vtRequest(metal.tex[kTexMetalRough], metal.sampler[kTexMetalRough], matSlotUv(metal, kTexMetalRough, uv), matSlotDuv(metal, kTexMetalRough, duvdx), matSlotDuv(metal, kTexMetalRough, duvdy), p.feedback, p.stats, p.statsBase, false);
    [unroll] for (uint slot = 0; slot < 5; ++slot)
    {
        if (vtIsVirtual(m.tex[slot]) && m.sampler[slot] == p.table)
            vtRequest(m.tex[slot], m.sampler[slot], matSlotUv(m, slot, uv), matSlotDuv(m, slot, duvdx), matSlotDuv(m, slot, duvdy), p.feedback, p.stats, p.statsBase, slot == kTexBaseColor);
    }
}
