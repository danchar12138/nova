#include <doctest/doctest.h>

#include <cmath>
#include <limits>
#include <stdexcept>

#include "nova/platform/window_json.h"

TEST_CASE("window display identity, scale and restored pixel coordinates") {
    auto check = [](bool condition, const char* message) {
        if (!condition)
            throw std::runtime_error(message);
    };
    nova::platform::WindowState s;
    s.displayId = 1;
    s.width = s.logicalWidth = 2560;
    s.height = s.logicalHeight = 1600;
    s.pixelDensity = 1;
    s.contentScale = s.displayScale = 1.5f;
    s.setDesktop(2560, 1600, 1, 300);
    check(s.confirmsFullscreen(false) && !s.confirmsFullscreen(true), "desktop-sized window is still windowed");
    s.fullscreen = true;
    check(s.confirmsFullscreen(true) && !s.confirmsFullscreen(false), "Windows 150% desktop uses physical pixels");
    check(s.pixelsX(100) == 100 && s.pixelsY(-3) == -3, "UI scale must not multiply Windows input");
    const auto first = windowJson(s);
    s.displayId = 2;
    s.contentScale = s.displayScale = 1.25f;
    s.setDesktop(2560, 1600, 1, 60);
    const auto second = windowJson(s);
    check(first.at("displayId") == 1 && second.at("displayId") == 2 && first.at("displayScale") == 1.5 &&
              second.at("displayScale") == 1.25 && second.at("contentScale") == 1.25 &&
              second.at("pixelDensity") == 1 && second.at("desktopRefreshHz") == 60,
          "same-size monitor change must be visible");
    s.setDesktop(1920, 1080, 2, 120);
    check(!s.confirmsFullscreen(true), "old client on new monitor");
    s.width = 3840;
    s.height = 2160;
    check(s.confirmsFullscreen(true), "desktop mode density converts coordinates to pixels");
    s.logicalWidth = 2560;
    s.logicalHeight = 1441;
    check(s.pixelsX(-10) == -15 && std::abs(s.pixelsY(720.5f) - 1080) < 0.001f, "per-axis input rounding");
    s.setDesktop(1920, 1080, std::numeric_limits<float>::quiet_NaN(), 120);
    check(!s.confirmsFullscreen(true) && !s.desktopWidth && !s.desktopHeight && !s.desktopRefreshHz,
          "unknown desktop cannot confirm or retain stale observations");
    s.displayId = 0;
    s.setDesktop(3840, 2160, 1, 60);
    check(!s.confirmsFullscreen(true) && !s.desktopWidth, "missing display must not confirm fullscreen");
}
