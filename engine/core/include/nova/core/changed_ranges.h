#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <vector>

namespace nova {

struct ChangedRange {
    uint32_t first, end;
};

// A 16-item tile cannot hide 16 consecutive unchanged items between its first and last
// change. Merge shorter gaps to bound run count and keep dense poses contiguous.
// Compare raw bits, including NaN payloads and signed zero.
inline std::vector<ChangedRange> changedRanges(const void* previous, const void* submitted, uint32_t count,
                                               size_t stride) {
    const auto* a = static_cast<const uint8_t*>(previous);
    const auto* b = static_cast<const uint8_t*>(submitted);
    auto equal = [&](size_t first, size_t n) {
        return std::memcmp(a + first * stride, b + first * stride, n * stride) == 0;
    };
    constexpr uint32_t tile = 16;
    std::vector<ChangedRange> result;
    for (uint32_t i = 0; i < count;) {
        const uint32_t length = std::min(tile, count - i);
        if (!equal(i, length)) {
            uint32_t first = i, end = i + length;
            while (equal(first, 1)) ++first;
            while (equal(end - 1, 1)) --end;
            if (!result.empty() && first - result.back().end < tile)
                result.back().end = end;
            else
                result.push_back({first, end});
        }
        i += length;
    }
    return result;
}

}  // namespace nova
