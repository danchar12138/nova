#pragma once

#include <string>
#include <vector>

namespace nova::app {

/// Entry point of the command line. `args` excludes the executable name. Returns the process exit code and always
/// prints the one-line JSON summary as the last line of stdout (PLAN section 8.2).
int runCommandLine(const std::vector<std::string>& args);

/// `nova cook <project> [asset ...]`: cooks glTF assets into <project>/.nova/cache. Prints the JSON summary line.
int runCook(const std::vector<std::string>& args);

}  // namespace nova::app
