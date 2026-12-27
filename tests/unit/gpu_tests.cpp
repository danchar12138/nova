#include <doctest/doctest.h>

#include <nlohmann/json.hpp>

#include "nova/app/frame_renderer.h"
#include "nova/gpu/gpu.h"
#include "nova/gpu/shader_compiler.h"
#include "nova/platform/system.h"

using namespace nova;
namespace fs = std::filesystem;

namespace {
fs::path dataDir() {
    return fs::path(NOVA_TEST_DATA_DIR);
}
}  // namespace

TEST_CASE("GPU contracts reject unknown spellings and parameter overflow without a device") {
    CHECK(gpu::parseFormat("d32float") == nvrhi::Format::UNKNOWN);
    CHECK(gpu::parseFormat("depth32float") == nvrhi::Format::D32);
    CHECK(gpu::parseFormat("bc7srgb") == nvrhi::Format::BC7_UNORM_SRGB);
    CHECK(gpu::validateParamBytes(0, "draw").ok());
    CHECK(gpu::validateParamBytes(gpu::kMaxParamBytes, "draw").ok());
    for (const auto* operation : {"draw", "dispatch", "dispatchIndirect"}) {
        const auto result = gpu::validateParamBytes(gpu::kMaxParamBytes + 1, operation);
        REQUIRE_FALSE(result.ok());
        CHECK(result.error().code == &err::GPU_7);
        const auto& message = result.error().message;
        CHECK(message.find(operation) != std::string::npos);
        CHECK(message.find("129 bytes") != std::string::npos);
        CHECK(message.find("128 bytes") != std::string::npos);
        CHECK(message.find("DescriptorHandle<StructuredBuffer<T>>") != std::string::npos);
    }
    gpu::CompiledProgram program;
    program.layoutJson = R"({"size":128})";
    CHECK(gpu::validateParamLayout(program, "cached.slang").ok());
    for (const auto* bad : {"", "{}", R"({"size":-1})", R"({"size":"128"})"}) {
        program.layoutJson = bad;
        CHECK_FALSE(gpu::validateParamLayout(program, "cached.slang").ok());
    }
}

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

    // This reflection fixture deliberately exceeds b0. Compilation remains available for inspection.
    const auto checked = gpu::validateParamLayout(program, "params.slang");
    REQUIRE_FALSE(checked.ok());
    CHECK(checked.error().code == &err::GPU_7);
    CHECK(checked.error().message.find("params.slang main b0 p") != std::string::npos);
    CHECK(checked.error().message.find("weights") != std::string::npos);
    CHECK(checked.error().message.find("BufferUsage.Storage") != std::string::npos);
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

TEST_CASE("Native output probes distinguish GPU changes from returns without stealing readback tickets") {
    auto adapters = platform::enumerateAdapters();
    auto selected = platform::selectAdapter(adapters, {});
    REQUIRE(selected.ok());
    rhi::DeviceDesc dd;
    dd.adapter = selected.takeValue();
    dd.validation = rhi::ValidationMode::Layer;
    auto created = rhi::Device::create(dd);
    REQUIRE_MESSAGE(created.ok(), (created.ok() ? "" : created.error().message));
    auto device = created.takeValue();
    gpu::GpuDesc gd;
    gd.device = device.get();
    gd.engineShaderDir = dataDir().parent_path().parent_path() / "shaders";
    gd.nativeProbeLimit = 3;
    gd.nativeProbeBytes = 3 * 2 * 256 * 5;
    auto layer = gpu::Gpu::create(gd);
    REQUIRE_MESSAGE(layer.ok(), (layer.ok() ? "" : layer.error().message));
    auto gpu = layer.takeValue();
    app::FrameRenderer::Desc rd;
    rd.gpu = gpu.get();
    auto renderer = app::FrameRenderer::create(*device, nullptr, 64, 64, rd);
    REQUIRE(renderer.ok());
    gpu::TextureDesc td;
    td.width = 17;  // force row padding; not a UAV
    td.height = 5;
    td.usage = gpu::TextureUsage::RenderTarget | gpu::TextureUsage::CopySrc;
    auto texture = gpu->createTexture(td);
    REQUIRE(texture.ok());
    const auto id = texture.value().id;
    gpu->registerNative("test", [](const gpu::NativeCall& call) {
        const auto state = call.cmd->getTextureSubresourceState(call.textures[0], 0, 0);
        call.declareOutputs({0});
        CHECK(call.cmd->getTextureSubresourceState(call.textures[0], 0, 0) == state);
        if (call.values->front() == 1)
            call.cmd->clearTextureFloat(call.textures[0], nvrhi::AllSubresources, nvrhi::Color(1, 0, 0, 1));
        using Status = gpu::NativeResult::Status;
        call.result.status = call.values->front() == 2 ? Status::Failed : Status::ReturnedOk;
    });
    app::FramePacket packet;
    packet.frame = 1;
    packet.commands = std::make_shared<gpu::FrameCommands>();
    packet.commands->frame = 1;
    packet.commands->list = {gpu::CmdClearTexture{id, {0, 0, 0, 1}, 1}, gpu::CmdNative{"test", {id}, {0}},
                             gpu::CmdNative{"test", {id}, {1}},         gpu::CmdNative{"test", {id}, {2}},
                             gpu::CmdNative{"test", {id}, {0}},         gpu::CmdReadTexture{id, 42}};
    packet.commands->list.push_back(gpu::CmdReadTexture{id, 43, [](size_t) { return std::shared_ptr<uint8_t[]>{}; }});
    packet.commands->list.push_back(gpu::CmdReadTexture{id, 44});
    app::FrameStats stats;
    REQUIRE(renderer.value()->render(packet, &stats, nullptr).ok());
    REQUIRE(stats.activity.native.size() == 4);
    CHECK(stats.activity.native.back().notSampled == 1);
    gpu->finishNativeProbes();
    const auto samples = gpu->nativeSamples();
    REQUIRE(samples.size() == 3);
    CHECK(samples[0].state == "unchanged");
    CHECK(samples[1].state == "changed");
    CHECK(samples[1].callIndex == 1);
    CHECK(samples[2].state == "callback_failed");
    CHECK(gpu->pollReadbacks().empty());
    gpu->frameCompleted(1);
    const auto tickets = gpu->pollReadbacks();
    REQUIRE(tickets.size() == 3);
    CHECK(tickets[1].ticket == 43);
    CHECK(tickets[1].failed);
    CHECK(tickets[1].data.view().empty());
    for (size_t i : {0, 2}) {
        CHECK(tickets[i].ticket == 42 + i);
        REQUIRE_FALSE(tickets[i].failed);
        const auto data = tickets[i].data.view();
        REQUIRE(data.size() == tickets[i].rowPitch * td.height);
        CHECK(data.front() == 255);
        CHECK(data.back() == 0);
    }
    renderer.value().reset();
    gpu.reset();
    const auto audit = device->shutdown();
    CHECK(audit.validationErrors == 0);
    CHECK(audit.liveObjects == 0);
}
