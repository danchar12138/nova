#pragma once

#include <nlohmann/json_fwd.hpp>

#include "nova/gpu/shader_compiler.h"

namespace nova::gpu {

// Verify native 16-bit matrix layouts at compile time. The packaged game consumes only the resolved JSON.
bool resolveDxilOffsets(nlohmann::json& params, const std::vector<CompiledEntryPoint>& entries);

}  // namespace nova::gpu
