#pragma once

#include <cstdint>
#include <filesystem>
#include <span>
#include <vector>

#include "nova/core/result.h"

namespace nova {

/// Read the entire file in one transfer. Short reads fail without publishing partial bytes.
Result<std::vector<uint8_t>> readWholeFile(const std::filesystem::path& path);

/// Publish a closed file in an existing directory. If overwrite is false, refuse an occupied destination.
Result<void> publishBytes(const std::filesystem::path& path, std::span<const uint8_t> data, bool overwrite);

}  // namespace nova
