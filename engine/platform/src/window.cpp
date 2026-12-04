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
            default:
                break;
        }
    }
    return keepRunning;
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
