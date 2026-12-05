#pragma once

// Runtime Slang compilation to DXIL (PLAN sections 3.5 and 12.5). Shader files are re-read on every compile so hot
// reload sees edits; failures return the compiler's diagnostics and never touch a previously compiled shader.

#include <cstdint>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::gpu {

enum class ShaderStage { Compute, Vertex, Pixel, Mesh, Amplitude };

struct EntryPointRequest {
    std::string name;
    ShaderStage stage = ShaderStage::Compute;
};

struct CompiledEntryPoint {
    std::string name;
    ShaderStage stage = ShaderStage::Compute;
    std::vector<uint8_t> dxil;
    uint32_t threadGroupSize[3] = {1, 1, 1};
};

struct CompiledProgram {
    std::vector<CompiledEntryPoint> entryPoints;
    /// JSON description of the parameter block (see docs/architecture/gpu.md): field names, offsets, sizes and kinds.
    std::string layoutJson;
    /// Source files the program was built from (the file itself and every module it imported), absolute paths.
    std::vector<std::filesystem::path> dependencies;
    /// Warnings from the compiler, may be empty.
    std::string diagnostics;
};

class ShaderCompiler {
public:
    static Result<std::unique_ptr<ShaderCompiler>> create(const std::vector<std::filesystem::path>& searchPaths);
    ~ShaderCompiler();
    ShaderCompiler(const ShaderCompiler&) = delete;
    ShaderCompiler& operator=(const ShaderCompiler&) = delete;

    /// Compiles `file` with the listed entry points. On failure the message holds the compiler diagnostics
    /// (Slang diagnostics: `error[E30015]: text` followed by ` --> file:line:col`).
    Result<CompiledProgram> compile(const std::filesystem::path& file, const std::vector<EntryPointRequest>& entries,
                                    const std::vector<std::string>& defines = {});

private:
    ShaderCompiler();
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

const char* stageName(ShaderStage stage);

}  // namespace nova::gpu
