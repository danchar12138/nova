#pragma once

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <span>

namespace nova {

// Sorted disjoint item ranges. Bound both scratch and downstream work submissions even for noise.
struct ChangedRanges {
    struct Range {
        uint32_t first, end;
    };
    std::array<Range, 32> runs{};
    size_t size = 0;
    std::span<const Range> items() const { return {runs.data(), size}; }

    void append(uint32_t first, uint32_t end) {
        if (size == runs.size()) {
            // Absorb the smallest gap, retaining distant isolated edits.
            size_t merge = size;
            uint32_t gap = first - runs.back().end;
            for (size_t i = 1; i < size; ++i) {
                const uint32_t distance = runs[i].first - runs[i - 1].end;
                if (distance < gap) {
                    merge = i;
                    gap = distance;
                }
            }
            if (merge == size) {
                runs.back().end = end;
                return;
            }
            runs[merge - 1].end = runs[merge].end;
            for (size_t i = merge; i + 1 < size; ++i) runs[i] = runs[i + 1];
            --size;
        }
        runs[size++] = {first, end};
    }
};

// Both streams have count items of stride bytes. Skip equal blocks, trim only the two
// endpoints of each changed run. Comparisons are bitwise, including NaN payloads and signed zero.
inline ChangedRanges changedRanges(const void* previous, const void* submitted, uint32_t count, size_t stride) {
    const auto* a = static_cast<const uint8_t*>(previous);
    const auto* b = static_cast<const uint8_t*>(submitted);
    auto equal = [&](size_t first, size_t n) {
        return std::memcmp(a + first * stride, b + first * stride, n * stride) == 0;
    };
    ChangedRanges result;
    uint32_t first = count;
    auto close = [&](uint32_t end) {
        if (first == count)
            return;
        while (first < end && equal(first, 1)) ++first;
        while (first < end && equal(end - 1, 1)) --end;
        if (first < end)
            result.append(first, end);
        first = count;
    };
    for (uint32_t i = 0; i < count;) {
        const uint32_t length = std::min(64u, count - i);
        if (equal(i, length))
            close(i);
        else if (first == count)
            first = i;
        i += length;
    }
    close(count);
    return result;
}

}  // namespace nova
