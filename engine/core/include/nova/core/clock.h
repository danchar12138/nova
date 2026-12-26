#pragma once

#include <cstdint>

namespace nova {

/// Monotonic nanoseconds since an arbitrary epoch.
uint64_t nowNs();

/// Monotonic nanoseconds at the first call to this function; call it first thing in main() to time startup.
uint64_t processStartNs();

/// Milliseconds elapsed since processStartNs().
double millisecondsSinceStart();

}  // namespace nova
