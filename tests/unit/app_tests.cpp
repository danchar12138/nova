#include <doctest/doctest.h>

#include <filesystem>
#include <fstream>

#include "nova/app/options.h"
#include "nova/platform/adapter.h"

using namespace nova;
namespace fs = std::filesystem;

namespace {
fs::path makeProject(const char* name, const char* json = nullptr) {
    fs::path dir = fs::temp_directory_path() / name;
    fs::create_directories(dir);
    if (json) {
        std::ofstream(dir / "nova.json") << json;
    }
    return dir;
}
}  // namespace

TEST_CASE("run options: key=value overrides and nova.json defaults") {
    fs::path dir = makeProject(
        "nova-test-opts",
        R"({"name":"demo","window":{"width":800,"height":600},"debug":{"clearColor":[1,0,0,1]}})");
    auto r = app::parseRunOptions({dir.string(), "autoshot=3", "headless=1", "res=640x360", "validation=0"});
    REQUIRE(r.ok());
    const app::RunOptions& o = r.value();
    CHECK(o.autoshot == 3);
    CHECK(o.headless);
    CHECK(o.width == 640);
    CHECK(o.height == 360);
    CHECK(o.validation == rhi::ValidationMode::Off);
    CHECK(o.validationExplicit);
    CHECK(o.clearColor[0] == 1.0f);

    auto defaults = app::parseRunOptions({dir.string()});
    REQUIRE(defaults.ok());
    CHECK_FALSE(defaults.value().validationExplicit);
    CHECK(defaults.value().width == 800);
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST_CASE("run options: invalid input fails with NV-APP codes") {
    fs::path dir = makeProject("nova-test-opts2");
    auto unknown = app::parseRunOptions({dir.string(), "bogus=1"});
    REQUIRE_FALSE(unknown.ok());
    CHECK(unknown.error().code == &err::APP_1);
    CHECK_FALSE(app::parseRunOptions({dir.string(), "res=abc"}).ok());
    CHECK_FALSE(app::parseRunOptions({dir.string(), "validation=maybe"}).ok());
    CHECK_FALSE(app::parseRunOptions({}).ok());
    auto missing = app::parseRunOptions({(dir / "nope").string()});
    REQUIRE_FALSE(missing.ok());
    CHECK(missing.error().code == &err::APP_2);
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST_CASE("adapter requests parse") {
    using platform::AdapterPreference;
    CHECK(platform::parseAdapterRequest("auto").value().preference == AdapterPreference::Auto);
    CHECK(platform::parseAdapterRequest("discrete").value().preference == AdapterPreference::Discrete);
    CHECK(platform::parseAdapterRequest("integrated").value().preference == AdapterPreference::Integrated);
    auto idx = platform::parseAdapterRequest("2");
    REQUIRE(idx.ok());
    CHECK(idx.value().preference == AdapterPreference::Index);
    CHECK(idx.value().index == 2);
    CHECK_FALSE(platform::parseAdapterRequest("2x").ok());
    CHECK_FALSE(platform::parseAdapterRequest("fastest").ok());
}

TEST_CASE("adapter selection skips duplicates and refuses unsupported GPUs") {
    using platform::AdapterInfo;
    auto make = [](uint32_t index, const char* name, bool meets, bool integrated, bool duplicate) {
        AdapterInfo a;
        a.index = index;
        a.name = name;
        a.probed = true;
        a.d3d12 = true;
        a.integrated = integrated;
        a.duplicate = duplicate;
        if (!meets) a.missingRequired.push_back("Mesh Shader Tier 1");
        return a;
    };
    std::vector<AdapterInfo> list = {make(0, "dGPU", true, false, false), make(1, "dGPU", true, false, true),
                                     make(2, "iGPU", false, true, false)};
    auto autoPick = platform::selectAdapter(list, {});
    REQUIRE(autoPick.ok());
    CHECK(autoPick.value().index == 0);

    platform::AdapterRequest igpu;
    igpu.preference = platform::AdapterPreference::Integrated;
    auto refused = platform::selectAdapter(list, igpu);
    REQUIRE_FALSE(refused.ok());
    CHECK(refused.error().code == &err::ENV_1);
    CHECK(refused.error().message.find("Mesh Shader Tier 1") != std::string::npos);

    platform::AdapterRequest nothing;
    nothing.preference = platform::AdapterPreference::Index;
    nothing.index = 9;
    CHECK_FALSE(platform::selectAdapter(list, nothing).ok());
}
