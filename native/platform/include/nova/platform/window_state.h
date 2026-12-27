#pragma once

#include <cmath>
#include <cstdint>
#include <string>

namespace nova::platform {

/// One SDL observation. Zero means unknown for display, desktop and scale measurements.
struct WindowState {
    uint32_t width = 0, height = 0, desktopWidth = 0, desktopHeight = 0;  // pixels
    uint32_t logicalWidth = 0, logicalHeight = 0;                         // SDL window coordinates
    uint32_t displayId = 0;                                               // SDL display ID for this session
    float pixelDensity = 0;                                               // pixels per window coordinate
    float displayScale = 0;                                               // recommended UI scale in this window
    float contentScale = 0;                                               // OS scale on this display
    float desktopRefreshHz = 0;
    bool fullscreen = false, pending = false;
    std::string error;

    bool confirmsFullscreen(bool on) const {
        return fullscreen == on && (!on || (displayId && desktopWidth && desktopHeight && width == desktopWidth &&
                                            height == desktopHeight));
    }

    // SDL display modes carry their own density, independent of OS UI scaling.
    void setDesktop(int w, int h, float density, float hz) {
        desktopWidth = desktopHeight = 0;
        desktopRefreshHz = 0;
        if (!displayId || w <= 0 || h <= 0 || !std::isfinite(density) || density <= 0)
            return;
        const double x = std::round(static_cast<double>(w) * density);
        const double y = std::round(static_cast<double>(h) * density);
        if (x < 1 || y < 1 || x > UINT32_MAX || y > UINT32_MAX)
            return;
        desktopWidth = static_cast<uint32_t>(x);
        desktopHeight = static_cast<uint32_t>(y);
        desktopRefreshHz = std::isfinite(hz) && hz > 0 ? hz : 0;
    }

    float pixelsX(float x) const { return logicalWidth && width ? x * (static_cast<float>(width) / logicalWidth) : x; }
    float pixelsY(float y) const {
        return logicalHeight && height ? y * (static_cast<float>(height) / logicalHeight) : y;
    }
};

}  // namespace nova::platform
