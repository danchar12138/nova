#pragma once

// Fatal errors and assertions. Nothing here ever shows a dialog (PLAN D9): a fatal error is written to the log and to
// a crash report, then the process exits with a non-zero code. The platform layer installs the real handler (crash
// report with call stack, summary line on stdout); core falls back to log + abort so it works standalone in tests.

#include <source_location>
#include <string_view>

#include "nova/core/error_codes.h"

namespace nova {

using FatalHandler = void (*)(const ErrorCode& code, std::string_view category, std::string_view message,
                              const std::source_location& where);

/// Installs the process-wide fatal handler (called once by the platform layer at startup).
void setFatalHandler(FatalHandler handler);

/// Logs at fatal level and terminates the process. Never returns.
[[noreturn]] void fatal(const ErrorCode& code, std::string_view category, std::string_view message,
                        const std::source_location& where = std::source_location::current());

[[noreturn]] void assertFailed(const char* expression, std::string_view message, const std::source_location& where);

}  // namespace nova

// NOVA_ASSERT is active in Debug and Dev builds only; in Profile and Shipping the condition is not evaluated.
#if defined(NOVA_CONFIG_DEBUG) || defined(NOVA_CONFIG_DEV)
#define NOVA_ASSERT(cond, message)                                                                  \
    (static_cast<bool>(cond) ? static_cast<void>(0)                                                 \
                             : ::nova::assertFailed(#cond, (message), std::source_location::current()))
#else
#define NOVA_ASSERT(cond, message) static_cast<void>(0)
#endif
