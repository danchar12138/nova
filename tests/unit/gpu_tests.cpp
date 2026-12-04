#include <doctest/doctest.h>

#include <nlohmann/json.hpp>

#include "nova/gpu/shader_compiler.h"
#include "nova/platform/system.h"

using namespace nova;
namespace fs = std::filesystem;

namespace {
fs::path dataDir() { return fs::path(NOVA_TEST_DATA_DIR); }
}  // namespace

TEST_CASE("Slang compiles a compute shader to DXIL and reflects its parameter block") {
    auto compiler = gpu::ShaderCompiler::create({});
    REQUIRE(compiler.ok());
    auto result = compiler.value()->compile(dataDir() / "params.slang", {{"main", gpu::ShaderStage::Compute}});
    REQUIRE_MESSAGE(result.ok(), (result.ok() ? "" : result.error().message));
    const gpu::CompiledProgram& program = result.value();
    REQUIRE(program.entryPoints.size() == 1);
    CHECK(program.entryPoints[0].dxil.size() > 100);
    CHECK(program.entryPoints[0].dxil[0] == 'D');  // "DXBC" container magic of DXIL
    CHECK(program.entryPoints[0].threadGroupSize[0] == 8);
    CHECK(program.entryPoints[0].threadGroupSize[2] == 1);

    auto layout = nlohmann::json::parse(program.layoutJson);
    CAPTURE(layout.dump());
    CHECK(layout["name"] == "p");
    auto& fields = layout["fields"];
    REQUIRE(fields.size() == 7);
    CHECK(fields[0]["name"] == "outTex");
    CHECK(fields[0]["kind"] == "vector");  // a DescriptorHandle is lowered to uint2 {heap index, 0}
    CHECK(fields[0]["count"] == 2);
    CHECK(fields[0]["offset"] == 0);
    CHECK(fields[0]["size"] == 8);
    CHECK(fields[1]["name"] == "size");
    CHECK(fields[1]["kind"] == "vector");
    CHECK(fields[1]["offset"] == 8);
    CHECK(fields[2]["name"] == "time");
    CHECK(fields[2]["scalar"] == "float");
    CHECK(fields[5]["kind"] == "matrix");
    CHECK(fields[6]["kind"] == "array");
    CHECK(fields[6]["count"] == 3);
}

TEST_CASE("Slang reports file, line and message for compile errors") {
    auto compiler = gpu::ShaderCompiler::create({});
    REQUIRE(compiler.ok());
    auto result = compiler.value()->compile(dataDir() / "broken.slang", {{"main", gpu::ShaderStage::Compute}});
    REQUIRE_FALSE(result.ok());
    CHECK(result.error().code == &err::SHADER_1);
    CAPTURE(result.error().message);
    CHECK(result.error().message.find("broken.slang:5:") != std::string::npos);
    CHECK(result.error().message.find("undefinedName") != std::string::npos);

    auto missing = compiler.value()->compile(dataDir() / "nope.slang", {{"main", gpu::ShaderStage::Compute}});
    REQUIRE_FALSE(missing.ok());
    CHECK(missing.error().code == &err::SHADER_2);
}
