#pragma once

#include <string>
#include <vector>

namespace nova::app {

/// Entry point of the command line. `args` excludes the executable name. Returns the process exit code and always
/// prints the one-line JSON summary as the last line of stdout (PLAN section 8.2).
int runCommandLine(const std::vector<std::string>& args);

}  // namespace nova::app
