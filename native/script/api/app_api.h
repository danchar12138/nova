#pragma once

// Native application API as seen by scripts (see gpu_api.h for the annotation rules): quitting the game and the mouse mode of the window.

#include <cstdint>
#include <string>

#include "nova/core/result.h"

namespace nova::script::api {

// @fn
/// Asks the engine to end the run after the current frame (the exit code is 0). Does nothing in a headless run that has no `frames=` limit besides ending it.
Result<void> appQuit();

// @fn
/// Sets the mouse mode of the window: `relative` captures the mouse (it is hidden, never leaves the window, and the movement arrives as `dx`/`dy` of mouse_move events);
/// `visible` shows or hides the cursor when it is not captured. Ignored without a window.
Result<void> windowSetMouse(bool relative, bool visible);

// @fn
/// Turns text input of the window on or off. SDL3 sends no typed text (and no IME composition) until it is on; key events arrive either way. `UI` does this
/// by itself while a text field has the focus, so a script only needs it for its own text entry. Ignored without a window.
Result<void> windowSetTextInput(bool on);

// @fn
/// Returns the current window and desktop pixel extents and fullscreen request state as JSON, or null without a window.
Result<std::string> windowState();

// @fn
/// Requests desktop fullscreen or restores the previous window. False if headless or already switching.
Result<bool> windowFullscreen(bool on);

// @fn
/// Requests client size in pixels. False if headless, fullscreen, switching or out of range.
Result<bool> windowResize(uint32_t width, uint32_t height);

/// Read by the app each frame.
bool appQuitRequested();
/// True once after windowSetMouse was called; `relative` and `visible` receive the requested mode.
bool takeMouseRequest(bool& relative, bool& visible);
/// True once after windowSetTextInput was called; `on` receives the requested state.
bool takeTextInputRequest(bool& on);
void appReset();

}  // namespace nova::script::api
