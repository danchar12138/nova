#pragma once

// SDL3 window. The window lives on its own thread, which creates it and runs the OS message loop: third-party software
// that hooks window messages (audio enhancers, overlays, capture tools) can stall a message pump for 100 ms or more
// (found in P15 with Nahimic), and a stalled pump on the game thread is a hitch for the player. The game thread only
// reads what the window thread collected. Headless runs never create one.

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <condition_variable>
#include <thread>
#include <vector>

#include "nova/core/result.h"

struct SDL_Window;

namespace nova::platform {

enum class WindowMode { Windowed, Borderless, Fullscreen };

/// A keyboard or mouse event, in the form scripts, ctl and replay files use.
struct InputEvent {
    enum class Type { Key, MouseMove, MouseButton, Wheel, Text, GamepadButton, GamepadAxis };
    Type type = Type::Key;
    std::string key;     // Key: SDL key name ("W", "Space", "Left Shift", ...); Text: the typed UTF-8 text; GamepadButton/GamepadAxis: SDL's name ("a", "dpad_up", "leftx", ...)
    int button = 0;      // MouseButton: 1 left, 2 middle, 3 right
    bool down = false;   // Key, MouseButton
    float x = 0, y = 0;  // MouseMove: pixel position; Wheel: scroll amounts; GamepadAxis: x is the value (sticks -1..1, triggers 0..1)
    float dx = 0, dy = 0;  // MouseMove: movement since the previous event (what a captured mouse reports)
    bool hasPosition = false;  // MouseButton: omitted x/y leave the cursor where it is, including on replay.
    bool hasDelta = false;     // MouseMove: explicit zero movement is not a position delta.
    uint32_t clientWidth = 0, clientHeight = 0;  // Source client pixels for positioned mouse events.
    int pad = 0;         // GamepadButton, GamepadAxis: index of the controller (in the order they were connected)
};

struct WindowDesc {
    std::string title = "nova";
    uint32_t width = 1280;
    uint32_t height = 720;
    WindowMode mode = WindowMode::Windowed;
};

/// A coherent observation, not the requested dimensions. Desktop pixels are zero if unknown.
struct WindowState {
    uint32_t width = 0, height = 0, desktopWidth = 0, desktopHeight = 0;
    bool fullscreen = false, pending = false;
    std::string error;
};

class Window {
public:
    /// Initialises SDL video and creates the window. Fails with NV-PLATFORM-0001 / 0002 and never shows a dialog.
    static Result<std::unique_ptr<Window>> create(const WindowDesc& desc);
    ~Window();
    Window(const Window&) = delete;
    Window& operator=(const Window&) = delete;

    /// Returns false once the user asked to close the window. (The OS events are processed by the window's own thread.)
    bool pumpEvents();

    /// Keyboard and mouse events collected by pumpEvents since the last call.
    std::vector<InputEvent> drainInput();

    /// Captures the mouse (`relative`: hidden, confined, movement as dx/dy) or shows/hides the cursor. Applied by the window thread within a few milliseconds.
    void setMouseMode(bool relative, bool visible);

    /// Turns text input on or off (SDL_StartTextInput / SDL_StopTextInput on the window thread, applied within a few milliseconds). SDL3 sends no text events
    /// (and no IME composition) until it is on; key events keep arriving either way. Off by default.
    void setTextInput(bool on);
    /// Enqueue a desktop fullscreen change, rejected if another request is outstanding.
    bool requestFullscreen(bool on);
    /// Request client pixels on the SDL thread. Actual dimensions are reported by state().
    bool requestSize(uint32_t width, uint32_t height);
    WindowState state() const;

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
    void threadMain(const WindowDesc& desc);
    void handleEvent(const void* event);
    int padIndex(uint32_t joystickId) const;

    SDL_Window* window_ = nullptr;
    void* hwnd_ = nullptr;
    std::thread thread_;
    std::atomic<bool> stop_{false};
    std::atomic<bool> closeRequested_{false};
    std::atomic<bool> resized_{false};
    std::atomic<bool> mouseDirty_{false}, mouseRelative_{false}, mouseVisible_{true};
    std::atomic<bool> textDirty_{false}, textWanted_{false};
    std::vector<void*> gamepads_;   // SDL_Gamepad* in connection order (window thread only)
    void observeWindow();
    mutable std::mutex stateMutex_;
    WindowState state_;
    uint32_t desiredWidth_ = 0, desiredHeight_ = 0;
    bool desiredFullscreen_ = false;
    std::atomic<bool> changeDirty_{false};
    uint64_t changeDeadline_ = 0;  // only used on the SDL thread
    std::mutex mutex_;
    std::vector<InputEvent> input_;
    // Hand-over of the creation result from the window thread.
    std::mutex startMutex_;
    std::condition_variable startCv_;
    bool started_ = false;
    std::string startError_;
    int startFailure_ = 0;   // 0 started, 1 SDL_Init failed (PLATFORM_1), 2 SDL_CreateWindow failed (PLATFORM_2)
};

}  // namespace nova::platform
