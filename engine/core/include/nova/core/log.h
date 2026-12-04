#pragma once

// Structured JSONL logging (PLAN section 8.2). One JSON object per line:
//   {"t":12.345,"f":740,"lvl":"error","cat":"gpu","code":"NV-GPU-0002","msg":"...","hint":"...","src":"...","data":{...}}
// `code` and `hint` are always present for warn and above. Logging never shows a dialog and never throws.

#include <cstdint>
#include <filesystem>
#include <format>
#include <string>
#include <string_view>

#include "nova/core/error_codes.h"

namespace nova::log {

enum class Level { Trace, Debug, Info, Warn, Error, Fatal };

struct Config {
    /// Output goes to <runDir>/logs/run-<timestamp>.jsonl and <runDir>/logs/latest.jsonl. Empty: stderr only.
    std::filesystem::path runDir;
    Level minLevel = Level::Info;
    /// Echo human-readable lines to stderr (always for warn and above).
    bool echoInfo = true;
};

/// Opens the log files. Safe to call once, early. Logging before init() goes to stderr only.
void init(const Config& config);
void shutdown();

/// Sets the frame number stamped into the `f` field.
void setFrame(uint64_t frame);

/// Absolute path of this run's log file, or empty if file logging is off.
std::filesystem::path runLogPath();

/// Number of records written at the given level since init().
uint32_t count(Level level);

/// Writes one record. `code` may be null for levels below Warn. `dataJson` must be a valid JSON value or empty.
void write(Level level, std::string_view category, const ErrorCode* code, std::string_view message,
           std::string_view hint = {}, std::string_view source = {}, std::string_view dataJson = {});

/// Escapes text for use inside a JSON string literal (no surrounding quotes).
std::string jsonEscape(std::string_view text);

template <class... Args>
void info(std::string_view category, std::format_string<Args...> fmt, Args&&... args) {
    write(Level::Info, category, nullptr, std::format(fmt, std::forward<Args>(args)...));
}
template <class... Args>
void debug(std::string_view category, std::format_string<Args...> fmt, Args&&... args) {
    write(Level::Debug, category, nullptr, std::format(fmt, std::forward<Args>(args)...));
}
template <class... Args>
void warn(const ErrorCode& code, std::string_view category, std::format_string<Args...> fmt, Args&&... args) {
    write(Level::Warn, category, &code, std::format(fmt, std::forward<Args>(args)...), code.hint);
}
template <class... Args>
void error(const ErrorCode& code, std::string_view category, std::format_string<Args...> fmt, Args&&... args) {
    write(Level::Error, category, &code, std::format(fmt, std::forward<Args>(args)...), code.hint);
}

}  // namespace nova::log
