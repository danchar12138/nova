#include "nova/core/clock.h"

#include <chrono>

namespace nova {

uint64_t nowNs() {
    return static_cast<uint64_t>(
        std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch())
            .count());
}

uint64_t processStartNs() {
    static const uint64_t start = nowNs();
    return start;
}

double millisecondsSinceStart() {
    return static_cast<double>(nowNs() - processStartNs()) / 1.0e6;
}

}  // namespace nova
