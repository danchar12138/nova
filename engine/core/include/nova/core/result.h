#pragma once

// Result<T>: success value or Error. Engine code does not use exceptions (PLAN section 3.8).

#include <string>
#include <utility>
#include <variant>

#include "nova/core/error_codes.h"

namespace nova {

struct Error {
    const ErrorCode* code = nullptr;
    std::string message;

    std::string describe() const { return (code ? code->str() + ": " : std::string()) + message; }
};

template <class T>
class Result {
public:
    Result(T value) : data_(std::move(value)) {}
    Result(Error error) : data_(std::move(error)) {}

    bool ok() const { return std::holds_alternative<T>(data_); }
    explicit operator bool() const { return ok(); }

    T& value() { return std::get<T>(data_); }
    const T& value() const { return std::get<T>(data_); }
    T takeValue() { return std::move(std::get<T>(data_)); }
    const Error& error() const { return std::get<Error>(data_); }

private:
    std::variant<T, Error> data_;
};

template <>
class Result<void> {
public:
    Result() = default;
    Result(Error error) : error_(std::move(error)), ok_(false) {}

    bool ok() const { return ok_; }
    explicit operator bool() const { return ok_; }
    const Error& error() const { return error_; }

private:
    Error error_;
    bool ok_ = true;
};

inline Error makeError(const ErrorCode& code, std::string message) {
    return Error{&code, std::move(message)};
}

}  // namespace nova
