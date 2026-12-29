// Both lighting caches evict only in a separate resolve dispatch. During insertion
// a vacant slot can become live, but a live key cannot disappear or move.
static const uint kVoxelExpired = 2u;
static const uint kVoxelProbes = 8u;

uint insertVoxel(RWStructuredBuffer<uint> keys, uint capacity, uint index, uint key)
{
    bool checkedTail = false;
    for (uint i = 0; i < kVoxelProbes; ++i)
    {
        uint slot = (index + i) & (capacity - 1u);
        uint prev;
        InterlockedCompareExchange(keys[slot], 0u, key, prev);
        if (prev == 0u || prev == key) return slot;
        if (prev != kVoxelExpired) continue;
        // An eviction must not hide an older collision. Check the remaining
        // probe window once before reusing any hole, including across wraparound.
        if (!checkedTail)
        {
            for (uint j = i + 1; j < kVoxelProbes; ++j)
            {
                uint at = (index + j) & (capacity - 1u);
                uint other = keys[at];
                if (other == key) return at;
                if (other == 0u) break;
            }
            checkedTail = true;
        }
        InterlockedCompareExchange(keys[slot], kVoxelExpired, key, prev);
        if (prev == kVoxelExpired || prev == key) return slot;
    }
    return 0xffffffffu;
}
