// nova/lightgrid: the clustered light lists (written by nova/lightcull.slang, read by nova/lighting.slang). Screen tiles of tileSize pixels times
// kLightSlices exponential depth slices; each cluster lists, in ascending order, the lights whose range reaches it. The buffer (EnvData.lightGrid):
//   words 0..4: tilesX, tilesY, tileSize, zNear (float bits), sliceScale = slices / ln(zFar / zNear) (float bits); word 8: allocation counter
//   word 16 + 2 * cluster: (first list word, light count); a count of kLightListAll marks a cluster whose list did not fit (shade with every light)
//   after the records: the lists (light indices).
// A lit pixel reads the cluster that holds it, so the lighting loop only visits lights that can reach the pixel: the result is the same as the
// loop over all lights (the lights left out contribute exactly nothing), in the same order.
import nova.common;

static const uint kLightSlices = 32u;
static const uint kLightListAll = 0xffffffffu;
static const uint kLightGridRecords = 16u;   // word index of the first cluster record

/// The lights to visit for the surface at `position` (shown at `pixel`): returns how many; read them with lightListIndex(gridIndex, listWord, k).
/// Without a grid (gridIndex == kInvalid) or when the cluster list overflowed: `total` with `listWord` = kInvalid (light k is light k).
uint lightListLookup(uint gridIndex, FrameData f, uint2 pixel, float3 position, uint total, out uint listWord)
{
    listWord = kInvalid;
    if (gridIndex == kInvalid)
        return total;
    ByteAddressBuffer grid = rawBuffer(gridIndex);
    uint tilesX = grid.Load(0);
    uint tileSize = grid.Load(8);
    float zNear = asfloat(grid.Load(12));
    float sliceScale = asfloat(grid.Load(16));
    float depth = -mul(f.view, float4(position, 1.0)).z;
    uint slice = depth <= zNear ? 0u : min(kLightSlices - 1u, (uint)(log(depth / zNear) * sliceScale));
    uint cluster = ((pixel.y / tileSize) * tilesX + pixel.x / tileSize) * kLightSlices + slice;
    uint2 record = grid.Load2((kLightGridRecords + cluster * 2u) * 4u);
    if (record.y == kLightListAll)
        return total;
    listWord = record.x;
    return record.y;
}

/// Index (into the light buffer) of the k-th light of a list from lightListLookup.
uint lightListIndex(uint gridIndex, uint listWord, uint k)
{
    return listWord == kInvalid ? k : rawBuffer(gridIndex).Load((listWord + k) * 4u);
}
