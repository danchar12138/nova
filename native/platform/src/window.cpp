#include "nova/platform/window.h"

#include <SDL3/SDL.h>

#include <algorithm>
#include <cmath>
#include <format>

namespace nova::platform {

Result<std::unique_ptr<Window>> Window::create(const WindowDesc& desc) {
    auto window = std::unique_ptr<Window>(new Window());
    Window* self = window.get();
    self->thread_ = std::thread([self, desc] { self->threadMain(desc); });
    {
        std::unique_lock lock(self->startMutex_);
        self->startCv_.wait(lock, [self] { return self->started_; });
    }
    if (self->startFailure_ != 0) {
        const int failure = self->startFailure_;
        const std::string reason = self->startError_;
        self->thread_.join();
        if (failure == 1) return makeError(err::PLATFORM_1, std::format("SDL_Init(video) failed: {}", reason));
        return makeError(err::PLATFORM_2, std::format("SDL_CreateWindow failed: {}", reason));
    }
    return window;
}

void Window::threadMain(const WindowDesc& desc) {
    auto report = [this](int failure, std::string reason) {
        std::lock_guard lock(startMutex_);
        startFailure_ = failure;
        startError_ = std::move(reason);
        started_ = true;
        startCv_.notify_all();
    };
    if (!SDL_InitSubSystem(SDL_INIT_VIDEO)) {
        report(1, SDL_GetError());
        return;
    }
    SDL_WindowFlags flags = SDL_WINDOW_RESIZABLE | SDL_WINDOW_HIGH_PIXEL_DENSITY;
    if (desc.mode == WindowMode::Borderless) flags |= SDL_WINDOW_BORDERLESS;
    if (desc.mode == WindowMode::Fullscreen) flags |= SDL_WINDOW_FULLSCREEN;
    SDL_Window* handle = SDL_CreateWindow(desc.title.c_str(), static_cast<int>(desc.width), static_cast<int>(desc.height), flags);
    if (!handle) {
        std::string reason = SDL_GetError();
        SDL_QuitSubSystem(SDL_INIT_VIDEO);
        report(2, std::move(reason));
        return;
    }
    window_ = handle;
    SDL_InitSubSystem(SDL_INIT_GAMEPAD);   // no controller support is not an error
    SDL_PropertiesID props = SDL_GetWindowProperties(handle);
    hwnd_ = SDL_GetPointerProperty(props, SDL_PROP_WINDOW_WIN32_HWND_POINTER, nullptr);
    observeWindow();
    report(0, {});

    // The message loop: wakes on every event, and every few milliseconds to see whether the window is being destroyed.
    SDL_Event event;
    while (!stop_.load()) {
        if (changeDirty_.exchange(false)) {
            uint32_t width = 0, height = 0;
            bool target = false;
            {
                std::lock_guard lock(stateMutex_);
                target = desiredFullscreen_;
                width = desiredWidth_;
                height = desiredHeight_;
            }
            // Never hold the state lock across SDL calls: the game thread keeps running.
            const float density = width ? SDL_GetWindowPixelDensity(handle) : 1.0f;
            auto units = [density](uint32_t px) {
                return std::max(1, static_cast<int>(std::lround(static_cast<double>(px) / density)));
            };
            if (width ? std::isfinite(density) && density > 0 && SDL_SetWindowSize(handle, units(width), units(height))
                      : SDL_SetWindowFullscreen(handle, target)) {
                changeDeadline_ = SDL_GetTicks() + 5000;
            } else {
                std::lock_guard lock(stateMutex_);
                state_.error = SDL_GetError();
                state_.pending = false;
            }
        }
        if (changeDeadline_ != 0)
            observeWindow();
        if (mouseDirty_.exchange(false)) {
            SDL_SetWindowRelativeMouseMode(handle, mouseRelative_.load());
            if (mouseVisible_.load() || mouseRelative_.load()) SDL_ShowCursor();
            else SDL_HideCursor();
        }
        if (textDirty_.exchange(false)) {
            if (textWanted_.load()) SDL_StartTextInput(handle);
            else SDL_StopTextInput(handle);
        }
        if (!SDL_WaitEventTimeout(&event, 5)) continue;
        do {
            handleEvent(&event);
        } while (SDL_PollEvent(&event));
    }
    for (void* pad : gamepads_) {
        if (pad) SDL_CloseGamepad(static_cast<SDL_Gamepad*>(pad));
    }
    gamepads_.clear();
    SDL_QuitSubSystem(SDL_INIT_GAMEPAD);
    SDL_DestroyWindow(handle);
    window_ = nullptr;
    SDL_QuitSubSystem(SDL_INIT_VIDEO);
}

Window::~Window() {
    stop_ = true;
    if (thread_.joinable()) thread_.join();
}

bool Window::pumpEvents() {
    return !closeRequested_.load();
}

void Window::handleEvent(const void* raw) {
    const SDL_Event& event = *static_cast<const SDL_Event*>(raw);
    auto push = [this](InputEvent&& e) {
        if (e.type == InputEvent::Type::MouseMove || e.hasPosition) {
            const auto client = state();
            // SDL reports positions and motion in window coordinates. Use the same
            // observation as the source dimensions, including per-axis rounding.
            e.x = client.pixelsX(e.x);
            e.y = client.pixelsY(e.y);
            e.dx = client.pixelsX(e.dx);
            e.dy = client.pixelsY(e.dy);
            e.clientWidth = client.width;
            e.clientHeight = client.height;
        }
        std::lock_guard lock(mutex_);
        input_.push_back(std::move(e));
    };
    switch (event.type) {
        case SDL_EVENT_QUIT:
        case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
            closeRequested_ = true;
            break;
        // A monitor or UI scale change need not resize the drawable. Re-query
        // the window even on removal, since the event may name its old display.
        case SDL_EVENT_DISPLAY_ADDED:
        case SDL_EVENT_DISPLAY_REMOVED:
        case SDL_EVENT_DISPLAY_MOVED:
        case SDL_EVENT_DISPLAY_ORIENTATION:
        case SDL_EVENT_DISPLAY_DESKTOP_MODE_CHANGED:
        case SDL_EVENT_DISPLAY_CURRENT_MODE_CHANGED:
        case SDL_EVENT_DISPLAY_CONTENT_SCALE_CHANGED:
        case SDL_EVENT_WINDOW_MOVED:
        case SDL_EVENT_WINDOW_RESIZED:
        case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED:
        case SDL_EVENT_WINDOW_DISPLAY_CHANGED:
        case SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED:
        case SDL_EVENT_WINDOW_RESTORED:
        case SDL_EVENT_WINDOW_ENTER_FULLSCREEN:
        case SDL_EVENT_WINDOW_LEAVE_FULLSCREEN:
            observeWindow();
            break;
        case SDL_EVENT_KEY_DOWN:
        case SDL_EVENT_KEY_UP:
            if (!event.key.repeat) {
                InputEvent e;
                e.type = InputEvent::Type::Key;
                e.key = SDL_GetKeyName(event.key.key);
                e.down = event.key.down;
                push(std::move(e));
            }
            break;
        case SDL_EVENT_MOUSE_MOTION: {
            InputEvent e;
            e.type = InputEvent::Type::MouseMove;
            e.hasDelta = true;
            e.x = event.motion.x;
            e.y = event.motion.y;
            e.dx = event.motion.xrel;
            e.dy = event.motion.yrel;
            push(std::move(e));
            break;
        }
        case SDL_EVENT_MOUSE_BUTTON_DOWN:
        case SDL_EVENT_MOUSE_BUTTON_UP: {
            InputEvent e;
            e.type = InputEvent::Type::MouseButton;
            e.button = event.button.button;
            e.down = event.button.down;
            e.hasPosition = true;
            e.x = event.button.x;
            e.y = event.button.y;
            push(std::move(e));
            break;
        }
        case SDL_EVENT_TEXT_INPUT: {
            InputEvent e;
            e.type = InputEvent::Type::Text;
            e.key = event.text.text ? event.text.text : "";
            push(std::move(e));
            break;
        }
        case SDL_EVENT_MOUSE_WHEEL: {
            InputEvent e;
            e.type = InputEvent::Type::Wheel;
            e.x = event.wheel.x;
            e.y = event.wheel.y;
            push(std::move(e));
            break;
        }
        case SDL_EVENT_GAMEPAD_ADDED: {
            if (SDL_Gamepad* pad = SDL_OpenGamepad(event.gdevice.which)) gamepads_.push_back(pad);
            break;
        }
        case SDL_EVENT_GAMEPAD_REMOVED: {
            for (auto& pad : gamepads_) {
                if (pad && SDL_GetGamepadID(static_cast<SDL_Gamepad*>(pad)) == event.gdevice.which) {
                    SDL_CloseGamepad(static_cast<SDL_Gamepad*>(pad));
                    pad = nullptr;   // the index of the others stays
                }
            }
            break;
        }
        case SDL_EVENT_GAMEPAD_BUTTON_DOWN:
        case SDL_EVENT_GAMEPAD_BUTTON_UP: {
            InputEvent e;
            e.type = InputEvent::Type::GamepadButton;
            const char* name = SDL_GetGamepadStringForButton(static_cast<SDL_GamepadButton>(event.gbutton.button));
            e.key = name ? name : "";
            e.down = event.gbutton.down;
            e.pad = padIndex(event.gbutton.which);
            push(std::move(e));
            break;
        }
        case SDL_EVENT_GAMEPAD_AXIS_MOTION: {
            InputEvent e;
            e.type = InputEvent::Type::GamepadAxis;
            const char* name = SDL_GetGamepadStringForAxis(static_cast<SDL_GamepadAxis>(event.gaxis.axis));
            e.key = name ? name : "";
            e.x = event.gaxis.value < 0 ? static_cast<float>(event.gaxis.value) / 32768.0f : static_cast<float>(event.gaxis.value) / 32767.0f;
            e.pad = padIndex(event.gaxis.which);
            push(std::move(e));
            break;
        }
        default:
            break;
    }
}

int Window::padIndex(uint32_t joystickId) const {
    for (size_t i = 0; i < gamepads_.size(); ++i) {
        if (gamepads_[i] && SDL_GetGamepadID(static_cast<SDL_Gamepad*>(gamepads_[i])) == joystickId) return static_cast<int>(i);
    }
    return 0;
}

void Window::setMouseMode(bool relative, bool visible) {
    mouseRelative_ = relative;
    mouseVisible_ = visible;
    mouseDirty_ = true;
}

void Window::setTextInput(bool on) {
    textWanted_ = on;
    textDirty_ = true;
}

std::vector<InputEvent> Window::drainInput() {
    std::vector<InputEvent> out;
    std::lock_guard lock(mutex_);
    out.swap(input_);
    return out;
}

void* Window::nativeHandle() const {
    return hwnd_;
}

uint32_t Window::width() const {
    return state().width;
}

uint32_t Window::height() const {
    return state().height;
}

WindowState Window::state() const {
    std::lock_guard lock(stateMutex_);
    return state_;
}

bool Window::requestFullscreen(bool on) {
    std::lock_guard lock(stateMutex_);
    if (state_.pending)
        return false;
    state_.error.clear();
    if (state_.confirmsFullscreen(on))
        return true;
    desiredWidth_ = desiredHeight_ = 0;
    desiredFullscreen_ = on;
    state_.pending = true;
    changeDirty_ = true;
    return true;
}

bool Window::requestSize(uint32_t width, uint32_t height) {
    std::lock_guard lock(stateMutex_);
    if (state_.pending || state_.fullscreen || !width || !height || width > 16384 || height > 16384)
        return false;
    state_.error.clear();
    if (state_.width == width && state_.height == height)
        return true;
    desiredFullscreen_ = false;
    desiredWidth_ = width;
    desiredHeight_ = height;
    state_.pending = true;
    changeDirty_ = true;
    return true;
}

void Window::observeWindow() {
    int w = 0, h = 0;
    if (!SDL_GetWindowSizeInPixels(window_, &w, &h)) {
        std::lock_guard lock(stateMutex_);
        state_.error = SDL_GetError();
        if (changeDeadline_) {
            state_.pending = false;
            changeDeadline_ = 0;
        }
        return;
    }
    WindowState observed;
    observed.width = static_cast<uint32_t>(std::max(0, w));
    observed.height = static_cast<uint32_t>(std::max(0, h));
    int logicalW = 0, logicalH = 0;
    if (SDL_GetWindowSize(window_, &logicalW, &logicalH) && logicalW > 0 && logicalH > 0) {
        observed.logicalWidth = static_cast<uint32_t>(logicalW);
        observed.logicalHeight = static_cast<uint32_t>(logicalH);
        // SDL derives pixel density from the width ratio. Reuse this exact sample.
        observed.pixelDensity = static_cast<float>(observed.width) / static_cast<float>(logicalW);
    }
    auto scale = [](float value) { return std::isfinite(value) && value > 0 ? value : 0.0f; };
    observed.displayId = SDL_GetDisplayForWindow(window_);
    if (observed.displayId) {
        observed.contentScale = scale(SDL_GetDisplayContentScale(observed.displayId));
        if (const auto* mode = SDL_GetDesktopDisplayMode(observed.displayId))
            observed.setDesktop(mode->w, mode->h, mode->pixel_density, mode->refresh_rate);
    }
    observed.displayScale = scale(SDL_GetWindowDisplayScale(window_));
    observed.fullscreen = (SDL_GetWindowFlags(window_) & SDL_WINDOW_FULLSCREEN) != 0;
    const uint64_t now = SDL_GetTicks();
    std::lock_guard lock(stateMutex_);
    const bool resized = state_.width != observed.width || state_.height != observed.height;
    observed.pending = state_.pending;
    observed.error = std::move(state_.error);
    state_ = std::move(observed);
    if (resized)
        resized_ = true;
    if (changeDeadline_ == 0)
        return;
    const bool matches = desiredWidth_
                             ? !state_.fullscreen && state_.width == desiredWidth_ && state_.height == desiredHeight_
                             : state_.confirmsFullscreen(desiredFullscreen_);
    if (!matches && now < changeDeadline_)
        return;
    if (!matches) {
        state_.error = std::format(
            "window change was not confirmed within 5 seconds (display {}, client {}x{} px, "
            "desktop {}x{} px, fullscreen {})",
            state_.displayId, state_.width, state_.height, state_.desktopWidth, state_.desktopHeight,
            state_.fullscreen);
    }
    state_.pending = false;
    changeDeadline_ = 0;
}

bool Window::consumeResized() {
    return resized_.exchange(false);
}

Result<void> Window::provokeSdlError() {
    if (!SDL_SetWindowFullscreen(nullptr, true)) {
        return makeError(err::PLATFORM_1, std::format("SDL call failed as expected: {}", SDL_GetError()));
    }
    return {};
}

}  // namespace nova::platform
