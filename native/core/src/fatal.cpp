#include "nova/core/fatal.h"

#include <cstdio>
#include <cstdlib>
#include <string>

#include "nova/core/log.h"

namespace nova {
namespace {
FatalHandler g_handler = nullptr;
}

void setFatalHandler(FatalHandler handler) {
    g_handler = handler;
}

void fatal(const ErrorCode& code, std::string_view category, std::string_view message,
           const std::source_location& where) {
    std::string src = std::string(where.file_name()) + ":" + std::to_string(where.line());
    log::write(log::Level::Fatal, category, &code, message, code.hint, src);
    if (g_handler) {
        g_handler(code, category, message, where);
    }
    // Fallback when no platform handler is installed (unit tests): no dialog, immediate non-zero exit.
    std::fprintf(stderr, "fatal %s: %.*s\n", code.str().c_str(), static_cast<int>(message.size()), message.data());
    std::fflush(stderr);
    std::_Exit(1);
}

void assertFailed(const char* expression, std::string_view message, const std::source_location& where) {
    std::string text = std::string("assertion failed: ") + expression;
    if (!message.empty()) {
        text += " (" + std::string(message) + ")";
    }
    fatal(err::ASSERT_1, "assert", text, where);
}

}  // namespace nova
