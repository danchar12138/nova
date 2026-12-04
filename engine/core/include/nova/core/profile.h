#pragma once

// Tracy instrumentation (PLAN section 3.11): active only in the Profile configuration, free otherwise.
//   NOVA_ZONE("name")  scoped CPU zone      NOVA_FRAME_MARK()  frame boundary

#if defined(NOVA_CONFIG_PROFILE)
#include <tracy/Tracy.hpp>
#define NOVA_ZONE(name) ZoneScopedN(name)
#define NOVA_FRAME_MARK() FrameMark
#else
#define NOVA_ZONE(name) static_cast<void>(0)
#define NOVA_FRAME_MARK() static_cast<void>(0)
#endif
