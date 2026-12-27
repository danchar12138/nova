// Implementations of the native application API declared in api/app_api.h.

#include <atomic>
#include <nlohmann/json.hpp>

#include "../api/app_api.h"
#include "host_internal.h"
#include "nova/platform/window.h"

namespace nova::script::api {
namespace {
std::atomic<bool> g_quit{false};
std::atomic<bool> g_mouseDirty{false};
std::atomic<bool> g_relative{false};
std::atomic<bool> g_visible{true};
std::atomic<bool> g_textDirty{false};
std::atomic<bool> g_textOn{false};
}  // namespace

Result<void> appQuit() {
    g_quit = true;
    return {};
}
Result<void> windowSetMouse(bool relative, bool visible) {
    g_relative = relative;
    g_visible = visible;
    g_mouseDirty = true;
    return {};
}
Result<void> windowSetTextInput(bool on) {
    g_textOn = on;
    g_textDirty = true;
    return {};
}
Result<std::string> windowState() {
    const auto* services = bindingContext().services;
    if (!services || !services->window)
        return std::string("null");
    const auto state = services->window->state();
    return nlohmann::json{{"width", state.width},
                          {"height", state.height},
                          {"fullscreen", state.fullscreen},
                          {"desktopWidth", state.desktopWidth},
                          {"desktopHeight", state.desktopHeight},
                          {"pending", state.pending},
                          {"error", state.error}}
        .dump();
}
Result<bool> windowFullscreen(bool on) {
    const auto* services = bindingContext().services;
    return services && services->window && services->window->requestFullscreen(on);
}

Result<bool> windowResize(uint32_t width, uint32_t height) {
    const auto* services = bindingContext().services;
    return services && services->window && services->window->requestSize(width, height);
}

bool takeTextInputRequest(bool& on) {
    if (!g_textDirty.exchange(false)) return false;
    on = g_textOn.load();
    return true;
}
bool appQuitRequested() { return g_quit.load(); }
bool takeMouseRequest(bool& relative, bool& visible) {
    if (!g_mouseDirty.exchange(false)) return false;
    relative = g_relative.load();
    visible = g_visible.load();
    return true;
}
void appReset() {
    g_quit = false;
    g_mouseDirty = false;
    g_relative = false;
    g_visible = true;
    g_textDirty = true;   // a reloaded script starts with text input off: tell the window
    g_textOn = false;
}

}  // namespace nova::script::api
