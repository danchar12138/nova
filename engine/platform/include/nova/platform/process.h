#pragma once

// Child process execution for build tools (esbuild, tsc). No console window is shown and no dialog can appear.

#include <filesystem>
#include <string>
#include <vector>

namespace nova::platform {

struct ProcessResult {
    int exitCode = -1;       // -1: the process could not be started, 124: timeout
    std::string output;      // stdout and stderr, interleaved
    double seconds = 0.0;
};

/// Runs `exe` with `args` (quoted as needed) and waits for it. `cwd` may be empty.
ProcessResult runProcess(const std::filesystem::path& exe, const std::vector<std::string>& args,
                         const std::filesystem::path& cwd = {}, unsigned timeoutMs = 60000);

}  // namespace nova::platform
