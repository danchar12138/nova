// Implementations of the native application API declared in api/app_api.h.

#include "../api/app_api.h"

#include <atomic>

namespace nova::script::api {
namespace {
std::atomic<bool> g_quit{false};
std::atomic<bool> g_mouseDirty{false};
std::atomic<bool> g_relative{false};
std::atomic<bool> g_visible{true};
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
}

}  // namespace nova::script::api
