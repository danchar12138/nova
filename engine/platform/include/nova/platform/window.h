#pragma once

// SDL3 window (PLAN section 12.4). Created and pumped on the game (main) thread. Headless runs never create one.

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/result.h"

struct SDL_Window;

namespace nova::platform {

enum class WindowMode { Windowed, Borderless, Fullscreen };

/// A keyboard or mouse event, in the form scripts, ctl and replay files use (PLAN section 8.3).
struct InputEvent {
    enum class Type { Key, MouseMove, MouseButton, Wheel, Text };
    Type type = Type::Key;
    std::string key;     // Key: SDL key name ("W", "Space", "Left Shift", ...); Text: the typed UTF-8 text
    int button = 0;      // MouseButton: 1 left, 2 middle, 3 right
    bool down = false;   // Key, MouseButton
    float x = 0, y = 0;  // MouseMove: pixel position; Wheel: scroll amounts
};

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

    /// Keyboard and mouse events collected by pumpEvents since the last call.
    std::vector<InputEvent> drainInput();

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
    std::vector<InputEvent> input_;
};

}  // namespace nova::platform
