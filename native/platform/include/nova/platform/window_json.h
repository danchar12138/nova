#pragma once

#include <nlohmann/json.hpp>

#include "nova/platform/window_state.h"

namespace nova::platform {

// Keep windowState() and perf.get display.window on the same live schema.
inline nlohmann::json windowJson(const WindowState& state) {
    return {{"width", state.width},
            {"height", state.height},
            {"logicalWidth", state.logicalWidth},
            {"logicalHeight", state.logicalHeight},
            {"displayId", state.displayId},
            {"pixelDensity", state.pixelDensity},
            {"displayScale", state.displayScale},
            {"contentScale", state.contentScale},
            {"desktopWidth", state.desktopWidth},
            {"desktopHeight", state.desktopHeight},
            {"desktopRefreshHz", state.desktopRefreshHz},
            {"fullscreen", state.fullscreen},
            {"pending", state.pending},
            {"error", state.error}};
}

}  // namespace nova::platform
