#pragma once

// Native application API as seen by scripts (see gpu_api.h for the annotation rules): quitting the game and the mouse mode of the window.

#include <cstdint>

#include "nova/core/result.h"

namespace nova::script::api {

// @fn
/// Asks the engine to end the run after the current frame (the exit code is 0). Does nothing in a headless run that has no `frames=` limit besides ending it.
Result<void> appQuit();

// @fn
/// Sets the mouse mode of the window: `relative` captures the mouse (it is hidden, never leaves the window, and the movement arrives as `dx`/`dy` of mouse_move events);
/// `visible` shows or hides the cursor when it is not captured. Ignored without a window.
Result<void> windowSetMouse(bool relative, bool visible);

/// Read by the app each frame.
bool appQuitRequested();
/// True once after windowSetMouse was called; `relative` and `visible` receive the requested mode.
bool takeMouseRequest(bool& relative, bool& visible);
void appReset();

}  // namespace nova::script::api
