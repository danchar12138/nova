#pragma once

// SDL3 window (PLAN section 12.4). Created and pumped on the game (main) thread. Headless runs never create one.

#include <cstdint>
#include <memory>
#include <string>

#include "nova/core/result.h"

struct SDL_Window;

namespace nova::platform {

enum class WindowMode { Windowed, Borderless, Fullscreen };

struct WindowDesc {
    std::string title = "nova";
    uint32_t width = 1280;
    uint32_t height = 720;
    WindowMode mode = WindowMode::Windowed;
};

class Window {
public:
    /// Initialises SDL video and creates the window. Fails with NV-PLATFORM-0001 / 0002 and never shows a dialog.
    static Result<std::unique_ptr<Window>> create(const WindowDesc& desc);
    ~Window();
    Window(const Window&) = delete;
    Window& operator=(const Window&) = delete;

    /// Processes pending OS events. Returns false once the user asked to close the window.
    bool pumpEvents();

    /// Native HWND as an opaque pointer (the rhi layer casts it).
    void* nativeHandle() const;
    /// Client size in pixels.
    uint32_t width() const;
    uint32_t height() const;
    /// True if the pixel size changed since the last call (resize or mode change).
    bool consumeResized();

    /// Test hook: performs an SDL call that is guaranteed to fail and returns the resulting error.
    static Result<void> provokeSdlError();

private:
    Window() = default;
    SDL_Window* window_ = nullptr;
    bool resized_ = false;
};

}  // namespace nova::platform
