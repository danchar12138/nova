#pragma once

// Module-private pieces shared between host.cpp and the generated bindings. Not part of the public API.

#include <v8.h>

#include <string>

#include "nova/script/host.h"

namespace nova::script {

/// Everything a native binding needs while it registers or runs.
struct BindingContext {
    HostServices* services = nullptr;
    /// Throws a JS Error carrying `code` (for example "NV-GPU-0007") so the script sees `error.code`.
    void (*throwCoded)(v8::Isolate*, const char* code, const std::string& message) = nullptr;
};

BindingContext& bindingContext();

/// Packaged games keep `<project>/.nova/...` and `<project>/saves/...` in the user data directory; returns `p` unchanged otherwise.
namespace api {
std::filesystem::path mapUserPath(const std::filesystem::path& p);
}

/// Converts a V8 string to UTF-8.
std::string toUtf8(v8::Isolate* isolate, v8::Local<v8::Value> value);
v8::Local<v8::String> fromUtf8(v8::Isolate* isolate, const std::string& text);

/// Throws an Error with the given code; returns so callers can `return` right after.
void throwCoded(v8::Isolate* isolate, const char* code, const std::string& message);

/// Defined by tools/bindgen output: installs every generated native function on `native`.
void installGeneratedBindings(v8::Isolate* isolate, v8::Local<v8::Context> context, v8::Local<v8::Object> native);

}  // namespace nova::script
