#pragma once

#include <cstdint>
#include <filesystem>
#include <span>

#include "nova/core/result.h"

namespace nova {

/// Publish a closed file in an existing directory. If overwrite is false, refuse an occupied destination.
Result<void> publishBytes(const std::filesystem::path& path, std::span<const uint8_t> data, bool overwrite);

}  // namespace nova
