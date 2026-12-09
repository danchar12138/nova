// nova/vtex: sampling of virtual textures (Q9, ADR 0032, lib/nova/render/vtex.ts).
//
// A material texture slot holds 0xC0000000 | id instead of an srv index when the texture is virtual, and the matching `sampler` word holds the
// heap index of the virtual texture table (a ByteAddressBuffer). Pages of 128 x 128 texels (with an 8 texel border) of all virtual textures
// live in one physical pool texture; a page table maps (texture, level, page x, page y) to a pool tile. The entry of a page that is not resident
// names the nearest resident ancestor (a coarser level), so a miss shows blurry texels, never a hole. Levels below the last full page are the
// tail: one small BC7 array texture that is always resident.
//
// Table (words): 0 pool srv, 1 pool sampler, 2 page table srv, 3 tail array srv, 4 tail sampler, 5 pool tiles per row, 6 pool 1/size (float),
// 7 max anisotropy, 8 lod bias (float); from word 16 on 64 byte records per texture (every system, baked BC7 or runtime generated RGBA8, has its own table, pool and page table):
//   0 info (log2 width | log2 height << 5 | flags << 10 | paged levels << 16), 1 first page table word, 2 tail slice, 3..11 first word of each level.
// Page table word: 0xffffffff = no page, else pool tile | (level of the page that is resident) << 24.
import nova.common;

static const uint kVtMask = 0xF0000000u;
static const uint kVtTag = 0xC0000000u;
static const uint kVtNoPage = 0xffffffffu;
static const uint kVtFlagSrgb = 1u;
static const uint kVtFlagWrap = 2u;

/// A pipeline compiled with NOVA_NO_VT (the resolve pass of a scene without virtual textures, renderer.ts) never takes the virtual branch of a texture slot: the
/// sampling code (page table walk, trilinear and anisotropic filtering) is dropped, with its registers.
bool vtIsVirtual(uint slotWord)
{
#ifdef NOVA_NO_VT
    return false;
#else
    return (slotWord & kVtMask) == kVtTag;
#endif
}

float3 vtSrgbToLinear(float3 c)
{
    float3 lo = c / 12.92;
    float3 hi = pow(max((c + 0.055) / 1.055, 0.0), 2.4);
    return float3(c.x <= 0.04045 ? lo.x : hi.x, c.y <= 0.04045 ? lo.y : hi.y, c.z <= 0.04045 ? lo.z : hi.z);
}

struct VtView
{
    ByteAddressBuffer table;
    ByteAddressBuffer pageTable;
    uint id;
    uint info;
    uint base;
    uint tailSlice;
    uint2 dims;       // texels of level 0
    uint paged;
    uint flags;
};

VtView vtOpenView(uint slotWord, uint tableIndex)
{
    VtView v;
    v.table = rawBuffer(tableIndex);
    uint4 h = v.table.Load4(0);
    v.pageTable = rawBuffer(h.z);
    v.id = slotWord & 0x00FFFFFFu;
    uint3 r = v.table.Load3(64u + v.id * 64u);
    v.info = r.x;
    v.base = r.y;
    v.tailSlice = r.z;
    v.dims = uint2(1u << (r.x & 31u), 1u << ((r.x >> 5) & 31u));
    v.flags = (r.x >> 10) & 63u;
    v.paged = r.x >> 16;
    return v;
}

/// Mip level the hardware would pick for these texel gradients (anisotropy up to `maxAniso`), and the anisotropy it would use.
float vtLod(float2 gx, float2 gy, float maxAniso)
{
    float lx = dot(gx, gx), ly = dot(gy, gy);
    float major = sqrt(max(lx, ly)), minor = sqrt(min(lx, ly));
    float n = clamp(ceil(major / max(minor, 1e-6)), 1.0, maxAniso);
    return log2(max(major / n, 1e-6));
}

/// The page table word of the page covering `p` (0..1 within the texture) at `level`; also returns the page's index in the page table through `index`.
uint vtPageEntry(VtView v, uint level, float2 p, out uint index)
{
    uint2 ld = max(v.dims >> level, uint2(1, 1));
    uint2 pages = max(ld / 128u, uint2(1, 1));
    uint2 pg = min(uint2(p * float2(ld)) / 128u, pages - 1u);
    uint first = v.table.Load(64u + v.id * 64u + 12u + level * 4u);
    index = v.base + first + pg.y * pages.x + pg.x;
    return v.pageTable.Load(index * 4u);
}

/// One bilinear/anisotropic sample at `level` (or the coarser resident ancestor). `ok` is false when no page of the texture is resident.
float4 vtSampleLevel(VtView v, uint level, float2 p, float2 gx, float2 gy, out bool ok)
{
    uint dummy;
    uint entry = vtPageEntry(v, level, p, dummy);
    ok = entry != kVtNoPage;
    if (!ok)
        return float4(0, 0, 0, 0);
    uint4 h = v.table.Load4(0);
    uint4 h2 = v.table.Load4(16);
    uint tile = entry & 0x00FFFFFFu;
    uint r = entry >> 24;
    uint tilesPerRow = h2.y;
    float invPool = asfloat(h2.z);
    uint2 rd = max(v.dims >> r, uint2(1, 1));
    float2 rp = p * float2(rd);
    uint2 rpages = max(rd / 128u, uint2(1, 1));
    uint2 rpg = min(uint2(rp) / 128u, rpages - 1u);
    float2 local = rp - float2(rpg * 128u) + 8.0;
    float2 phys = float2(uint2(tile % tilesPerRow, tile / tilesPerRow) * 144u) + local;
    float s = exp2(-float(r)) * invPool;
    return DescriptorHandle<Texture2D<float4>>(uint2(NonUniformResourceIndex(h.x), 0)).SampleGrad(samplerState(h.y), phys * invPool, gx * s, gy * s);
}

/// Samples virtual texture `slotWord` at the (already transformed) uv with its screen space derivatives. Trilinear, anisotropic like the hardware.
float4 vtSample(uint slotWord, uint tableIndex, float2 uv, float2 duvdx, float2 duvdy)
{
    VtView v = vtOpenView(slotWord, tableIndex);
    uint4 h = v.table.Load4(0);
    uint4 h2 = v.table.Load4(16);
    float maxAniso = float(h2.w);
    bool wrap = (v.flags & kVtFlagWrap) != 0u;
    float2 p = wrap ? frac(uv) : saturate(uv);
    float2 dims = float2(v.dims);
    float biasScale = exp2(asfloat(v.table.Load(32u)));   // 2^lodBias: the hardware sampler's LOD is a little higher than the ideal one
    float2 gx = duvdx * dims * biasScale, gy = duvdy * dims * biasScale;
    float lod = max(vtLod(gx, gy, maxAniso), 0.0);
    float top = float(v.paged - 1u);
    float lodC = min(lod, top);
    uint m0 = uint(floor(lodC));
    uint m1 = min(m0 + 1u, v.paged - 1u);
    float t = lodC - float(m0);
    bool ok0, ok1 = true;
    float4 c = vtSampleLevel(v, m0, p, gx, gy, ok0);
    if (ok0 && m1 != m0 && t > 0.0)
        c = lerp(c, vtSampleLevel(v, m1, p, gx, gy, ok1), ok1 ? t : 0.0);
    if (!ok0 || lod > top)
    {
        // Below the last page (or nothing resident yet): the tail, which is always there.
        float tailLod = max(lod - float(v.paged), 0.0);
        float4 tail = DescriptorHandle<Texture2DArray<float4>>(uint2(NonUniformResourceIndex(h.w), 0)).SampleLevel(samplerState(h2.x), float3(p, float(v.tailSlice)), tailLod);
        c = ok0 ? lerp(c, tail, saturate(lod - top)) : tail;
    }
    if ((v.flags & kVtFlagSrgb) != 0u)
        c.rgb = vtSrgbToLinear(c.rgb);
    return c;
}

/// Feedback: marks the page that `uv` needs at its mip level (nothing for the pinned levels: they are always resident). With `count`, also counts the
/// sample and whether the page is missing (a coarser level or the tail shows instead) in stats[statsBase + 0 .. 2] (samples, coarser level, no page at all).
void vtRequest(uint slotWord, uint tableIndex, float2 uv, float2 duvdx, float2 duvdy, RWStructuredBuffer<uint> feedback, RWStructuredBuffer<uint> stats, uint statsBase, bool count)
{
    VtView v = vtOpenView(slotWord, tableIndex);
    uint4 h2 = v.table.Load4(16);
    bool wrap = (v.flags & kVtFlagWrap) != 0u;
    float2 p = wrap ? frac(uv) : saturate(uv);
    float2 dims = float2(v.dims);
    float lod = max(vtLod(duvdx * dims, duvdy * dims, float(h2.w)), 0.0);
    uint m0 = uint(floor(min(lod, float(v.paged - 1u))));
    if (count)
        InterlockedAdd(stats[statsBase], 1u);
    if (m0 + 1u >= v.paged)
        return;
    uint index;
    uint entry = vtPageEntry(v, m0, p, index);
    feedback[index] = 1u;
    if (count)
    {
        if (entry == kVtNoPage)
            InterlockedAdd(stats[statsBase + 2u], 1u);
        else if ((entry >> 24) > m0)
            InterlockedAdd(stats[statsBase + 1u], 1u);
    }
}
