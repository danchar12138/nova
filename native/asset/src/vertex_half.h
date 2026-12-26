#pragma once

#include <cstdint>
#include <cstring>

namespace nova::asset {

// Round finite vertex data to binary16 (ties to even); callers validate the attribute range.
inline uint16_t toHalf(float f) {
    uint32_t x;
    std::memcpy(&x, &f, 4);
    const uint32_t sign = (x >> 16) & 0x8000u;
    const int32_t e = static_cast<int32_t>((x >> 23) & 0xff) - 127 + 15;
    auto roundEven = [](uint32_t value, uint32_t shift) {
        const uint32_t halfway = 1u << (shift - 1);
        return (value + halfway - 1u + ((value >> shift) & 1u)) >> shift;
    };
    uint32_t m = x & 0x7fffffu;
    if (e <= 0) {
        if (e < -10) return static_cast<uint16_t>(sign);
        m |= 0x800000u;
        const uint32_t shift = static_cast<uint32_t>(14 - e);
        return static_cast<uint16_t>(sign | roundEven(m, shift));
    }
    if (e >= 31) return static_cast<uint16_t>(sign | 0x7c00u);
    // A rounded mantissa of 1024 increments the exponent even when its low bit is already set.
    return static_cast<uint16_t>(sign | ((static_cast<uint32_t>(e) << 10) + roundEven(m, 13)));
}

}  // namespace nova::asset
