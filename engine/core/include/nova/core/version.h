#pragma once

// Engine version from the repository VERSION file and build configuration.

namespace nova {

/// Semantic version of the engine, e.g. "1.3.0".
const char* versionString();

/// Build configuration name: "debug", "dev", "profile" or "shipping" (PLAN section 3.11).
const char* buildConfigName();

}  // namespace nova
