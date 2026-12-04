#pragma once

// Engine version and build configuration. Placeholder implementation for P0 (PLAN section 12.3).

namespace nova {

/// Semantic version of the engine, e.g. "0.0.0".
const char* versionString();

/// Build configuration name: "debug", "dev", "profile" or "shipping" (PLAN section 3.11).
const char* buildConfigName();

}  // namespace nova
