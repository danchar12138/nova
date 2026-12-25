#pragma once

// Conversion helpers used by the code that tools/bindgen generates (generated/bindings.cpp). Every `fromJs` either fills
// the C++ value and returns true, or throws a JS TypeError (naming the offending argument path) and returns false.

#include <v8.h>

#include <array>
#include <cmath>
#include <cstdint>
#include <span>
#include <string>
#include <type_traits>
#include <vector>

#include "../generated/bind_structs.h"  // declares the struct converters before the container templates below use them
#include "host_internal.h"

namespace nova::script::bind {

struct Ctx {
    v8::Isolate* isolate;
    v8::Local<v8::Context> context;
};

inline bool typeError(Ctx& c, const std::string& message) {
    c.isolate->ThrowException(v8::Exception::TypeError(fromUtf8(c.isolate, message)));
    return false;
}

inline std::string describe(v8::Local<v8::Value> v) {
    if (v->IsUndefined()) return "undefined";
    if (v->IsNull()) return "null";
    if (v->IsBoolean()) return "a boolean";
    if (v->IsNumber()) return "a number";
    if (v->IsString()) return "a string";
    if (v->IsArray()) return "an array";
    if (v->IsFunction()) return "a function";
    return "an object";
}

inline bool fromJs(Ctx& c, v8::Local<v8::Value> v, bool& out, const std::string& what) {
    if (!v->IsBoolean()) return typeError(c, what + " must be a boolean, got " + describe(v));
    out = v->BooleanValue(c.isolate);
    return true;
}

template <class T>
    requires(std::is_arithmetic_v<T> && !std::is_same_v<T, bool>)
inline bool fromJs(Ctx& c, v8::Local<v8::Value> v, T& out, const std::string& what) {
    if (!v->IsNumber()) return typeError(c, what + " must be a number, got " + describe(v));
    double d = v->NumberValue(c.context).FromMaybe(0.0);
    if constexpr (std::is_integral_v<T>) {
        if (!std::isfinite(d) || d != std::floor(d)) return typeError(c, what + " must be an integer, got " + std::to_string(d));
        if (d < static_cast<double>(std::numeric_limits<T>::lowest()) || d > static_cast<double>(std::numeric_limits<T>::max())) {
            return typeError(c, what + " is out of range for a " + std::to_string(sizeof(T) * 8) + "-bit integer: " + std::to_string(d));
        }
    }
    out = static_cast<T>(d);
    return true;
}

inline bool fromJs(Ctx& c, v8::Local<v8::Value> v, std::string& out, const std::string& what) {
    if (!v->IsString()) return typeError(c, what + " must be a string, got " + describe(v));
    out = toUtf8(c.isolate, v);
    return true;
}

template <class T>
inline bool fromJs(Ctx& c, v8::Local<v8::Value> v, std::vector<T>& out, const std::string& what);

template <>
inline bool fromJs<uint8_t>(Ctx& c, v8::Local<v8::Value> v, std::vector<uint8_t>& out, const std::string& what) {
    if (v->IsArrayBufferView()) {
        v8::Local<v8::ArrayBufferView> view = v.As<v8::ArrayBufferView>();
        out.resize(view->ByteLength());
        view->CopyContents(out.data(), out.size());
        return true;
    }
    if (v->IsArrayBuffer()) {
        v8::Local<v8::ArrayBuffer> buffer = v.As<v8::ArrayBuffer>();
        out.resize(buffer->ByteLength());
        if (!out.empty()) std::memcpy(out.data(), buffer->Data(), out.size());
        return true;
    }
    return typeError(c, what + " must be an ArrayBuffer or typed array, got " + describe(v));
}

// Copies the contents of a typed array of element type E into a vector of T (a plain memcpy when the types are the same).
template <class E, class T>
inline void copyTyped(v8::Local<v8::TypedArray> ta, std::vector<T>& out) {
    const size_t n = ta->Length();
    if constexpr (std::is_same_v<E, T>) {
        // one pass: assign from the array's memory (resize + copy would zero the vector first)
        if (n) {
            const E* data = reinterpret_cast<const E*>(static_cast<const uint8_t*>(ta->Buffer()->Data()) + ta->ByteOffset());
            out.assign(data, data + n);
        } else {
            out.clear();
        }
    } else {
        out.resize(n);
        std::vector<E> tmp(n);
        if (n) ta->CopyContents(tmp.data(), n * sizeof(E));
        for (size_t i = 0; i < n; ++i) out[i] = static_cast<T>(tmp[i]);
    }
}

template <class T>
inline bool fromJs(Ctx& c, v8::Local<v8::Value> v, std::vector<T>& out, const std::string& what) {
    constexpr bool numeric = std::is_arithmetic_v<T> && !std::is_same_v<T, bool>;
    if constexpr (numeric) {
        // typed arrays are accepted wherever a numeric array is; this path matters (tens of thousands of elements per call)
        // (same element type, a floating point target or a lossless widening of integers: conversions that cannot fail; the rest takes the checked path)
        if (v->IsFloat32Array() && (std::is_same_v<T, float> || std::is_floating_point_v<T>)) { copyTyped<float>(v.As<v8::TypedArray>(), out); return true; }
        if (v->IsUint32Array() && (std::is_same_v<T, uint32_t> || std::is_floating_point_v<T> || (std::is_integral_v<T> && std::is_unsigned_v<T> && sizeof(T) >= 4))) {
            copyTyped<uint32_t>(v.As<v8::TypedArray>(), out);
            return true;
        }
        if (v->IsInt32Array() && (std::is_same_v<T, int32_t> || std::is_floating_point_v<T> || (std::is_integral_v<T> && std::is_signed_v<T> && sizeof(T) >= 4))) {
            copyTyped<int32_t>(v.As<v8::TypedArray>(), out);
            return true;
        }
    }
    if constexpr (numeric) {
        if (v->IsFloat64Array()) {
            // doubles (object ids above 2^32 travel this way): copied in one go, integer targets are checked per element
            v8::Local<v8::TypedArray> ta = v.As<v8::TypedArray>();
            std::vector<double> tmp(ta->Length());
            if (!tmp.empty()) ta->CopyContents(tmp.data(), tmp.size() * sizeof(double));
            out.resize(tmp.size());
            for (size_t i = 0; i < tmp.size(); ++i) {
                const double d = tmp[i];
                if constexpr (std::is_integral_v<T>) {
                    if (!std::isfinite(d) || d != std::floor(d) || d < static_cast<double>(std::numeric_limits<T>::lowest()) || d > static_cast<double>(std::numeric_limits<T>::max())) {
                        return typeError(c, what + "[" + std::to_string(i) + "] must be an integer in range, got " + std::to_string(d));
                    }
                }
                out[i] = static_cast<T>(d);
            }
            return true;
        }
    }
    if (v->IsFloat32Array() || v->IsUint32Array() || v->IsInt32Array()) {
        v8::Local<v8::TypedArray> ta = v.As<v8::TypedArray>();
        out.resize(ta->Length());
        for (uint32_t i = 0; i < ta->Length(); ++i) {
            v8::Local<v8::Value> e;
            if (!ta->Get(c.context, i).ToLocal(&e) || !fromJs(c, e, out[i], what + "[" + std::to_string(i) + "]")) return false;
        }
        return true;
    }
    if (!v->IsArray()) return typeError(c, what + " must be an array, got " + describe(v));
    v8::Local<v8::Array> array = v.As<v8::Array>();
    out.clear();
    out.resize(array->Length());
    for (uint32_t i = 0; i < array->Length(); ++i) {
        v8::Local<v8::Value> e;
        if (!array->Get(c.context, i).ToLocal(&e)) return false;
        if constexpr (numeric) {
            // the index is only formatted when the element is wrong (a message per element would dominate the cost)
            if (!e->IsNumber()) return typeError(c, what + "[" + std::to_string(i) + "] must be a number, got " + describe(e));
            const double d = e.As<v8::Number>()->Value();
            if constexpr (std::is_integral_v<T>) {
                if (!std::isfinite(d) || d != std::floor(d) || d < static_cast<double>(std::numeric_limits<T>::lowest()) || d > static_cast<double>(std::numeric_limits<T>::max())) {
                    return typeError(c, what + "[" + std::to_string(i) + "] must be an integer in range, got " + std::to_string(d));
                }
            }
            out[i] = static_cast<T>(d);
        } else if (!fromJs(c, e, out[i], what + "[" + std::to_string(i) + "]")) {
            return false;
        }
    }
    return true;
}

template <class T, size_t N>
inline bool fromJs(Ctx& c, v8::Local<v8::Value> v, std::array<T, N>& out, const std::string& what) {
    if (!v->IsArray()) return typeError(c, what + " must be an array of " + std::to_string(N) + " elements, got " + describe(v));
    v8::Local<v8::Array> array = v.As<v8::Array>();
    if (array->Length() != N) return typeError(c, what + " must have exactly " + std::to_string(N) + " elements, got " + std::to_string(array->Length()));
    for (uint32_t i = 0; i < N; ++i) {
        v8::Local<v8::Value> e;
        if (!array->Get(c.context, i).ToLocal(&e) || !fromJs(c, e, out[i], what + "[" + std::to_string(i) + "]")) return false;
    }
    return true;
}

inline bool fromJs(Ctx& c, v8::Local<v8::Value> v, std::span<const uint8_t>& out, const std::string& what) {
    if (v->IsUndefined() || v->IsNull()) {
        out = {};
        return true;
    }
    if (v->IsArrayBufferView()) {
        v8::Local<v8::ArrayBufferView> view = v.As<v8::ArrayBufferView>();
        auto* base = static_cast<const uint8_t*>(view->Buffer()->Data());
        out = std::span<const uint8_t>(base ? base + view->ByteOffset() : nullptr, view->ByteLength());
        return true;
    }
    if (v->IsArrayBuffer()) {
        v8::Local<v8::ArrayBuffer> buffer = v.As<v8::ArrayBuffer>();
        out = std::span<const uint8_t>(static_cast<const uint8_t*>(buffer->Data()), buffer->ByteLength());
        return true;
    }
    return typeError(c, what + " must be an ArrayBuffer or typed array, got " + describe(v));
}

/// A writable view of an ArrayBuffer or typed array: the native function fills the script's memory directly.
inline bool fromJs(Ctx& c, v8::Local<v8::Value> v, std::span<uint8_t>& out, const std::string& what) {
    if (v->IsArrayBufferView()) {
        v8::Local<v8::ArrayBufferView> view = v.As<v8::ArrayBufferView>();
        auto* base = static_cast<uint8_t*>(view->Buffer()->Data());
        out = std::span<uint8_t>(base ? base + view->ByteOffset() : nullptr, view->ByteLength());
        return true;
    }
    if (v->IsArrayBuffer()) {
        v8::Local<v8::ArrayBuffer> buffer = v.As<v8::ArrayBuffer>();
        out = std::span<uint8_t>(static_cast<uint8_t*>(buffer->Data()), buffer->ByteLength());
        return true;
    }
    return typeError(c, what + " must be an ArrayBuffer or typed array, got " + describe(v));
}

// Rejects properties the struct does not have, so a typo like `usge` fails loudly instead of being ignored.
inline bool checkKnownFields(Ctx& c, v8::Local<v8::Object> obj, std::span<const char* const> known, const std::string& what) {
    v8::Local<v8::Array> names;
    if (!obj->GetOwnPropertyNames(c.context).ToLocal(&names)) return true;
    for (uint32_t i = 0; i < names->Length(); ++i) {
        v8::Local<v8::Value> name;
        if (!names->Get(c.context, i).ToLocal(&name)) continue;
        std::string key = toUtf8(c.isolate, name);
        bool ok = false;
        for (const char* k : known) ok = ok || key == k;
        if (!ok) {
            std::string list;
            for (const char* k : known) list += (list.empty() ? "" : ", ") + std::string(k);
            return typeError(c, what + " has no property '" + key + "'. Valid properties: " + list);
        }
    }
    return true;
}

inline bool fromJs(Ctx& c, v8::Local<v8::Value> v, BufferTransfer& out, const std::string& what) {
    if (!v->IsArrayBuffer())
        return typeError(c, what + " must be an ArrayBuffer, got " + describe(v));
    out.buffer = v.As<v8::ArrayBuffer>();
    return true;
}

inline bool fromJs(Ctx& c, v8::Local<v8::Value>, gpu::ReadbackBytes&, const std::string& what) {
    return typeError(c, what + " is output only");
}

// ---- C++ -> JS ---------------------------------------------------------------------------------------------------

inline v8::Local<v8::Value> toJs(Ctx& c, bool v) { return v8::Boolean::New(c.isolate, v); }

template <class T>
    requires(std::is_arithmetic_v<T> && !std::is_same_v<T, bool>)
inline v8::Local<v8::Value> toJs(Ctx& c, T v) {
    return v8::Number::New(c.isolate, static_cast<double>(v));
}

inline v8::Local<v8::Value> toJs(Ctx& c, const std::string& v) { return fromUtf8(c.isolate, v); }

inline v8::Local<v8::Value> toJs(Ctx& c, const gpu::ReadbackBytes& v) {
    if (auto* transfer = std::get_deleter<TransferredAllocation>(v.memory))
        return v8::ArrayBuffer::New(c.isolate, transfer->store);
    if (std::get_deleter<ScriptAllocation>(v.memory)) {
        using Owner = std::shared_ptr<uint8_t[]>;
        auto store = v8::ArrayBuffer::NewBackingStore(
            v.memory.get(), v.length, [](void*, size_t, void* owner) { delete static_cast<Owner*>(owner); },
            new Owner(v.memory));
        return v8::ArrayBuffer::New(c.isolate, std::move(store));
    }
    auto buffer = v8::ArrayBuffer::New(c.isolate, v.length, v8::BackingStoreInitializationMode::kUninitialized);
    if (v.length)
        std::memcpy(buffer->Data(), v.memory.get(), v.length);
    return buffer;
}

inline v8::Local<v8::Value> toJs(Ctx& c, const std::vector<uint8_t>& v) {
    v8::Local<v8::ArrayBuffer> buffer = v8::ArrayBuffer::New(c.isolate, v.size());
    if (!v.empty()) std::memcpy(buffer->Data(), v.data(), v.size());
    return buffer;
}

template <class T>
inline v8::Local<v8::Value> toJs(Ctx& c, const std::vector<T>& v);
template <class T, size_t N>
inline v8::Local<v8::Value> toJs(Ctx& c, const std::array<T, N>& v);

template <class T>
inline v8::Local<v8::Value> toJs(Ctx& c, const std::vector<T>& v) {
    v8::Local<v8::Array> array = v8::Array::New(c.isolate, static_cast<int>(v.size()));
    for (uint32_t i = 0; i < v.size(); ++i) array->Set(c.context, i, toJs(c, v[i])).Check();
    return array;
}

template <class T, size_t N>
inline v8::Local<v8::Value> toJs(Ctx& c, const std::array<T, N>& v) {
    v8::Local<v8::Array> array = v8::Array::New(c.isolate, static_cast<int>(N));
    for (uint32_t i = 0; i < N; ++i) array->Set(c.context, i, toJs(c, v[i])).Check();
    return array;
}

inline void setField(Ctx& c, v8::Local<v8::Object> obj, const char* name, v8::Local<v8::Value> value) {
    obj->Set(c.context, fromUtf8(c.isolate, name), value).Check();
}

inline void throwResultError(Ctx& c, const Error& error) {
    std::string code = error.code ? error.code->str() : "NV-SCRIPT-0003";
    throwCoded(c.isolate, code.c_str(), error.message);
}

}  // namespace nova::script::bind
