#pragma once

#include <string>

// Error codes from error_codes.def as constants, e.g. nova::err::GPU_3.

namespace nova {

/// One entry of the central error table (PLAN section 3.8).
struct ErrorCode {
    const char* category;
    int number;
    const char* message;
    const char* hint;

    /// "NV-<CATEGORY>-<NNNN>", for example "NV-GPU-0003".
    std::string str() const;
};

namespace err {

#define NOVA_ERROR(cat, num, msg, hint) inline constexpr ErrorCode cat##_##num{#cat, num, msg, hint};
#include "nova/core/error_codes.def"
#undef NOVA_ERROR

}  // namespace err

/// Finds an entry of the table by its text form ("NV-GPU-0003"), or nullptr.
const ErrorCode* findErrorCode(const std::string& text);

}  // namespace nova
