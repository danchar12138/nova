#pragma once

// Process-level setup: no dialogs ever (PLAN D9), crash reports with call stacks, executable location.

#include <filesystem>
#include <string>

namespace nova::platform {

struct ProcessConfig {
    /// Command name echoed in the final JSON summary line on a fatal error, for example "run".
    std::string command;
    /// Crash reports (crash-<timestamp>.txt) are written here. Created on demand.
    std::filesystem::path crashDir;
};

/// Disables every OS and CRT error dialog and installs the fatal / crash handlers. Call once, first thing in main().
/// Afterwards a fatal error, assertion, unhandled C++ exception, access violation, abort() or invalid CRT parameter
/// writes a crash report, prints a one-line JSON summary to stdout, and exits with code 1. No window is ever shown.
void initProcess(const ProcessConfig& config);

/// Changes the crash report directory once the project directory is known.
void setCrashDir(const std::filesystem::path& dir);

/// Directory containing the running executable.
std::filesystem::path exeDir();

/// Absolute path of the newest crash report written by this process, or empty.
std::filesystem::path lastCrashReport();

/// Test hook: raises the given kind of failure ("access-violation", "abort", "terminate", "assert", "fatal").
/// Only the app's inject= option calls this, and only in Debug and Dev builds.
[[noreturn]] void injectCrash(const std::string& kind);

}  // namespace nova::platform
