// GPU-resident packed forest. One fixed draw record per displayed LOD.
struct Instance { float x; float z; uint style; };
struct CameraData { float4x4 viewProj; float4 eye; };
struct Params
{
    DescriptorHandle<RWStructuredBuffer<Instance>> placement;
    DescriptorHandle<StructuredBuffer<Instance>> trees;
    DescriptorHandle<RWStructuredBuffer<uint>> visibleWrite;
    DescriptorHandle<StructuredBuffer<uint>> visible;
    DescriptorHandle<RWStructuredBuffer<uint4>> args;
    DescriptorHandle<RWStructuredBuffer<uint>> counters;
    DescriptorHandle<StructuredBuffer<uint>> tiles;
    DescriptorHandle<StructuredBuffer<CameraData>> camera;
    float worldSize;
    float nearRange;
    float farRange;
    uint firstTile;
    uint tileCount;
    uint perTile;
    uint grid;
    uint capacity;
    uint seed;
    float timeSec;
    uint lod;
};
ConstantBuffer<Params> p : register(b0);

uint hash(uint n)
{
    n ^= n >> 16;
    n *= 0x7feb352du;
    n ^= n >> 15;
    n *= 0x846ca68bu;
    return n ^ (n >> 16);
}
float unit(uint bits) { return float(bits & 0xffffu) / 65536.0; }
float ground(float2 xz) { return sin(xz.x * .008) * 4.0 + cos(xz.y * .006 + xz.x * .003) * 3.0; }

[shader("compute")]
[numthreads(128, 1, 1)]
void generate(uint3 id : SV_DispatchThreadID)
{
    uint localTile = id.x / p.perTile;
    if (localTile >= p.tileCount) return;
    uint tile = localTile + p.firstTile, slot = id.x % p.perTile;
    uint index = tile * p.perTile + slot;
    uint h = hash(index ^ p.seed), k = hash(h + 1u);
    float2 jitter = float2(unit(h), unit(k));
    float side = ceil(sqrt(float(p.perTile)));
    float2 position = (float2(tile % p.grid, tile / p.grid) + (float2(slot % uint(side), slot / uint(side)) + jitter) / side)
                      * (p.worldSize / float(p.grid)) - p.worldSize*.5;
    p.placement[index] = Instance(position.x, position.y, hash(k));
    InterlockedAdd(p.counters[2], 1u);
}

[shader("compute")]
[numthreads(1, 1, 1)]
void reset(uint3 id : SV_DispatchThreadID)
{
    p.counters[0] = 0u;
    p.counters[1] = 0u;
}

[shader("compute")]
[numthreads(128, 1, 1)]
void cull(uint3 id : SV_DispatchThreadID)
{
    uint localTile = id.y;
    if (localTile >= p.tileCount) return;
    if (id.x >= p.perTile) return;
    uint index = p.tiles[localTile]*p.perTile + id.x;
    Instance tree = p.trees[index];
    float y = ground(float2(tree.x, tree.z));
    float3 center = float3(tree.x, y + 2.6, tree.z);
    float dist = distance(p.camera[0].eye.xyz, center);
    if (dist > p.farRange) return;
    float4 clip = mul(p.camera[0].viewProj, float4(center, 1));
    if (clip.w < -6 || any(abs(clip.xy) > clip.ww + 11)) return;
    uint lod = dist < p.nearRange ? 0u : 1u;
    uint slot;
    InterlockedAdd(p.counters[lod], 1u, slot);
    if (slot < p.capacity) p.visibleWrite[lod*p.capacity+slot] = index;
}

[shader("compute")]
[numthreads(1, 1, 1)]
void indirectArgs(uint3 id : SV_DispatchThreadID)
{
    p.args[0] = uint4(36u, min(p.counters[0], p.capacity), 0u, 0u);
    p.args[1] = uint4(12u, min(p.counters[1], p.capacity), 0u, 0u);
}

struct VertexOut
{
    float4 position : SV_Position;
    float3 color : COLOR0;
    float2 leaf : TEXCOORD0;
    nointerpolation uint farTree : TEXCOORD1;
};

[shader("vertex")]
VertexOut forestVertex(uint vertex : SV_VertexID, uint instance : SV_InstanceID)
{
    Instance tree = p.trees[p.visible[p.lod*p.capacity+instance]];
    float2 at = float2(tree.x, tree.z);
    float h = 3.2 + 3.0 * unit(tree.style), spread = .8 + .65 * unit(tree.style >> 13);
    float3 position = float3(at.x, ground(at), at.y);
    float2 leaf = 0;
    float tint = unit(tree.style >> 8);
    float3 color = lerp(float3(.07,.20,.08), float3(.21,.38,.14), tint);
    if (p.lod == 0)
    {
        // Three crown parts, tapered around the same stem. The local layer changes wind leverage.
        uint layer = vertex / 12u, face = (vertex % 12u) / 3u, corner = vertex % 3u;
        float a = 1.5707963 * float(face + uint(corner == 2u)) + tint*6.2831853;
        float radius = corner == 0u ? 0.0 : spread * (1.0-.22*float(layer));
        float y = (corner == 0u ? .62 : .20) + float(layer)*.19;
        position += float3(cos(a)*radius, y*h, sin(a)*radius);
        color *= .72 + .12*float(face) + .10*y;
    }
    else
    {
        // Crossed tapered silhouettes. The analytic edge avoids texture/alpha bandwidth.
        const float2 corners[6] = {float2(-1,0), float2(1,0), float2(1,1), float2(-1,0), float2(1,1), float2(-1,1)};
        leaf = corners[vertex % 6u];
        float a = tint*6.2831853 + (vertex >= 6u ? 1.5707963 : 0.0);
        position += float3(cos(a)*leaf.x*spread, h*leaf.y, sin(a)*leaf.x*spread);
    }
    float y = (position.y - ground(at)) / h;
    position.x += y*y * (.18*sin(p.timeSec*1.8+at.x*.031+at.y*.018) + .06*sin(p.timeSec*4.5+tint*9));
    VertexOut outVertex;
    outVertex.position = mul(p.camera[0].viewProj, float4(position, 1));
    outVertex.color = color;
    outVertex.leaf = leaf;
    outVertex.farTree = p.lod;
    return outVertex;
}

[shader("pixel")]
float4 forestPixel(VertexOut input) : SV_Target
{
    if (input.farTree != 0u && abs(input.leaf.x) > (1-input.leaf.y)*.94 + .06) discard;
    return float4(input.color, 1.0);
}
