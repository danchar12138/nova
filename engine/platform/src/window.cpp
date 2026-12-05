#include "nova/platform/window.h"

#include <SDL3/SDL.h>

#include <format>

namespace nova::platform {

Result<std::unique_ptr<Window>> Window::create(const WindowDesc& desc) {
    if (!SDL_InitSubSystem(SDL_INIT_VIDEO)) {
        return makeError(err::PLATFORM_1, std::format("SDL_Init(video) failed: {}", SDL_GetError()));
    }
    SDL_WindowFlags flags = SDL_WINDOW_RESIZABLE | SDL_WINDOW_HIGH_PIXEL_DENSITY;
    if (desc.mode == WindowMode::Borderless) flags |= SDL_WINDOW_BORDERLESS;
    if (desc.mode == WindowMode::Fullscreen) flags |= SDL_WINDOW_FULLSCREEN;
    SDL_Window* handle = SDL_CreateWindow(desc.title.c_str(), static_cast<int>(desc.width), static_cast<int>(desc.height), flags);
    if (!handle) {
        std::string reason = SDL_GetError();
        SDL_QuitSubSystem(SDL_INIT_VIDEO);
        return makeError(err::PLATFORM_2, std::format("SDL_CreateWindow failed: {}", reason));
    }
    auto window = std::unique_ptr<Window>(new Window());
    window->window_ = handle;
    return window;
}

Window::~Window() {
    if (window_) {
        SDL_DestroyWindow(window_);
        SDL_QuitSubSystem(SDL_INIT_VIDEO);
    }
}

bool Window::pumpEvents() {
    bool keepRunning = true;
    SDL_Event event;
    while (SDL_PollEvent(&event)) {
        switch (event.type) {
            case SDL_EVENT_QUIT:
            case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
                keepRunning = false;
                break;
            case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED:
                resized_ = true;
                break;
            case SDL_EVENT_KEY_DOWN:
            case SDL_EVENT_KEY_UP:
                if (!event.key.repeat) {
                    InputEvent e;
                    e.type = InputEvent::Type::Key;
                    e.key = SDL_GetKeyName(event.key.key);
                    e.down = event.key.down;
                    input_.push_back(std::move(e));
                }
                break;
            case SDL_EVENT_MOUSE_MOTION: {
                InputEvent e;
                e.type = InputEvent::Type::MouseMove;
                e.x = event.motion.x;
                e.y = event.motion.y;
                input_.push_back(std::move(e));
                break;
            }
            case SDL_EVENT_MOUSE_BUTTON_DOWN:
            case SDL_EVENT_MOUSE_BUTTON_UP: {
                InputEvent e;
                e.type = InputEvent::Type::MouseButton;
                e.button = event.button.button;
                e.down = event.button.down;
                e.x = event.button.x;
                e.y = event.button.y;
                input_.push_back(std::move(e));
                break;
            }
            case SDL_EVENT_TEXT_INPUT: {
                InputEvent e;
                e.type = InputEvent::Type::Text;
                e.key = event.text.text ? event.text.text : "";
                input_.push_back(std::move(e));
                break;
            }
            case SDL_EVENT_MOUSE_WHEEL: {
                InputEvent e;
                e.type = InputEvent::Type::Wheel;
                e.x = event.wheel.x;
                e.y = event.wheel.y;
                input_.push_back(std::move(e));
                break;
            }
            default:
                break;
        }
    }
    return keepRunning;
}

std::vector<InputEvent> Window::drainInput() {
    std::vector<InputEvent> out;
    out.swap(input_);
    return out;
}

void* Window::nativeHandle() const {
    SDL_PropertiesID props = SDL_GetWindowProperties(window_);
    return SDL_GetPointerProperty(props, SDL_PROP_WINDOW_WIN32_HWND_POINTER, nullptr);
}

uint32_t Window::width() const {
    int w = 0, h = 0;
    SDL_GetWindowSizeInPixels(window_, &w, &h);
    return static_cast<uint32_t>(w);
}

uint32_t Window::height() const {
    int w = 0, h = 0;
    SDL_GetWindowSizeInPixels(window_, &w, &h);
    return static_cast<uint32_t>(h);
}

bool Window::consumeResized() {
    bool r = resized_;
    resized_ = false;
    return r;
}

Result<void> Window::provokeSdlError() {
    if (!SDL_SetWindowFullscreen(nullptr, true)) {
        return makeError(err::PLATFORM_1, std::format("SDL call failed as expected: {}", SDL_GetError()));
    }
    return {};
}

}  // namespace nova::platform
