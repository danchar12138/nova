#include <doctest/doctest.h>

#include <filesystem>
#include <fstream>

#include "../../native/app/src/graph_timing.h"
#include "nova/app/options.h"
#include "nova/platform/adapter.h"
#include "nova/render/streamline.h"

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
        "nova-test-opts", R"({"name":"demo","window":{"width":800,"height":600},"debug":{"clearColor":[1,0,0,1]}})");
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

TEST_CASE("HDR options reject invalid modes, trailing text and out-of-range luminance before startup") {
    auto dir = makeProject("nova-test-hdr", R"({"render":{"hdr":"pq","paperWhiteNits":250,"peakNits":"auto"}})");
    const auto parsed = app::parseRunOptions({dir.string(), "paper-white=1000", "peak-nits=80"});
    REQUIRE(parsed.ok());
    CHECK(parsed.value().hdr == app::HdrMode::Pq);
    CHECK(parsed.value().paperWhiteNits == 1000);
    CHECK(parsed.value().peakNits == 80);
    for (const auto* arg : {"paper-white=1001", "paper-white=203x", "peak-nits=79", "peak-nits=NaN", "hdr=unknown"})
        CHECK_FALSE(app::parseRunOptions({dir.string(), arg}).ok());
    for (const auto* invalid : {R"({"render":{"hdr":"unknown"}})", R"({"render":{"paperWhiteNits":1001}})",
                                R"({"render":{"peakNits":50}})"}) {
        makeProject("nova-test-hdr", invalid);
        CHECK_FALSE(app::parseRunOptions({dir.string()}).ok());
    }
    std::error_code ec;
    fs::remove(dir / "nova.json", ec);
    fs::remove(dir, ec);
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
        if (!meets)
            a.missingRequired.push_back("Mesh Shader Tier 1");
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

TEST_CASE("graph timing joins opaque identities and sums repeated invocations") {
    using nlohmann::json;
    json graphs = json::parse(
        R"([{"passes":[{"name":"same","timing_key":"a/0"},{"name":"same","timing_key":"a/1"}]},{"passes":[{"name":"same","timing_key":"b/0"}]}])");
    const auto perf = json::parse(
        R"({"passes_available":true,"passes_frame":17,"gpu_ms":20,"passes":[{"name":"same","timing_key":"a/0","gpu_ms":1.25},{"name":"same","timing_key":"a/1","gpu_ms":2},{"name":"same","timing_key":"b/0","gpu_ms":4},{"name":"same","timing_key":"a/0","gpu_ms":0.75}]})");
    nova::app::attachGraphTimings(graphs, perf);
    CHECK(graphs[0]["passes"][0]["gpu_ms"] == 2.0);
    CHECK(graphs[0]["passes"][0]["timing_invocations"] == 2);
    CHECK(graphs[0]["gpu_ms_total"] == 4.0);
    CHECK(graphs[1]["gpu_ms_total"] == 4.0);
    CHECK(graphs[0]["frame_gpu_ms"] == 20.0);
    CHECK(graphs[0]["timing_frame"] == 17);
    CHECK(graphs[0]["gpu_ms_total_scope"] == "marker_intervals");
}

TEST_CASE("graph timing leaves absent and legacy identities unmeasured") {
    using nlohmann::json;
    json graphs =
        json::parse(R"([{"passes":[{"name":"same","timing_key":"unexecuted/0"}]},{"passes":[{"name":"same"}]}])");
    const auto perf = json::parse(
        R"({"passes_available":true,"passes_frame":18,"gpu_ms":5,"passes":[{"name":"same","gpu_ms":3},{"name":"same","timing_key":"executed/0","gpu_ms":2}]})");
    nova::app::attachGraphTimings(graphs, perf);
    CHECK(graphs[0]["passes"][0]["gpu_ms"].is_null());
    CHECK(graphs[0]["passes"][0]["timing_status"] == "not_observed");
    CHECK(graphs[1]["passes"][0]["timing_status"] == "missing_identity");
    CHECK(graphs[0]["gpu_ms_total"].is_null());
    CHECK(graphs[0]["gpu_ms_measured"].is_null());
}

TEST_CASE("graph timing rejects ambiguous identity ownership") {
    using nlohmann::json;
    json graphs = json::parse(R"([{"passes":[{"timing_key":"a/0"}]},{"passes":[{"timing_key":"a/0"}]}])");
    const auto perf = json::parse(R"({"passes_available":true,"passes":[{"timing_key":"a/0","gpu_ms":1}]})");
    nova::app::attachGraphTimings(graphs, perf);
    for (const auto& graph : graphs) {
        CHECK(graph["passes"][0]["timing_status"] == "ambiguous_identity");
        CHECK(graph["passes"][0]["gpu_ms"].is_null());
        CHECK(graph["gpu_ms_total"].is_null());
    }
}

TEST_CASE("graph timing exposes partial coverage without inventing a total") {
    using nlohmann::json;
    json graphs = json::parse(R"([{"passes":[{"timing_key":"a/0"},{"timing_key":"a/1"}]}])");
    const auto perf = json::parse(
        R"({"passes_available":true,"passes_frame":19,"gpu_ms":8,"passes":[{"timing_key":"a/0","gpu_ms":3}]})");
    nova::app::attachGraphTimings(graphs, perf);
    CHECK(graphs[0]["timing_status"] == "partial");
    CHECK_FALSE(graphs[0]["timing_available"].get<bool>());
    CHECK(graphs[0]["gpu_ms_total"].is_null());
    CHECK(graphs[0]["gpu_ms_measured"] == 3.0);
    CHECK(graphs[0]["passes"][1]["timing_invocations"].is_null());
}

TEST_CASE("graph timing discards unavailable samples and recovers") {
    using nlohmann::json;
    json graphs = json::parse(R"([{"passes":[{"timing_key":"a/0"}]}])");
    json perf = json::parse(
        R"({"passes_available":false,"passes_frame":null,"gpu_ms":8,"passes":[{"timing_key":"a/0","gpu_ms":3}]})");
    nova::app::attachGraphTimings(graphs, perf);
    CHECK(graphs[0]["passes"][0]["gpu_ms"].is_null());
    CHECK(graphs[0]["timing_frame"].is_null());
    CHECK(graphs[0]["frame_gpu_ms"].is_null());
    perf["passes_available"] = true;
    perf["passes_frame"] = 20;
    nova::app::attachGraphTimings(graphs, perf);
    CHECK(graphs[0]["gpu_ms_total"] == 3.0);
    CHECK(graphs[0]["timing_frame"] == 20);
}

TEST_CASE("graph timing preserves extension metadata and handles empty graphs") {
    using nlohmann::json;
    json graphs = json::parse(R"([null,7,{"custom":"extension"},{"passes":[]},{"passes":[null,{"timing_key":42}]}])");
    const auto perf = json::parse(R"({"passes_available":true,"passes":[]})");
    CHECK_NOTHROW(nova::app::attachGraphTimings(graphs, perf));
    CHECK(graphs[2]["custom"] == "extension");
    CHECK(graphs[3]["gpu_ms_total"].is_null());
    CHECK_FALSE(graphs[3]["timing_available"].get<bool>());
    CHECK(graphs[4]["passes"][0].is_null());
}

TEST_CASE("graphics requests: explicit project and CLI settings are validated together") {
    auto dir = makeProject("nova-test-exact-options", R"({"render":{"reflex":false,"denoiser":"rr"}})");
    CHECK_FALSE(app::parseRunOptions({dir.string(), "framegen=2x"}).ok());
    auto override = app::parseRunOptions({dir.string(), "framegen=3x", "reflex=on", "denoiser=nrd"});
    REQUIRE(override.ok());
    CHECK(override.value().denoiser == "nrd");
    CHECK(override.value().frameGeneration == 3);
    CHECK(override.value().reflex);
    for (auto invalid : {R"({"render":{"reflex":1}})", R"({"render":{"reflex":"auto"}})",
                         R"({"render":{"denoiser":"bad"}})", R"({"render":{"mode":"bad"}})"}) {
        auto r = app::parseRunOptions({makeProject("nova-test-exact-options", invalid).string()});
        REQUIRE_FALSE(r.ok());
        CHECK(r.error().code == &err::APP_2);
    }
    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST_CASE("frame generation: validate again once a late present reports the maximum") {
    using render::Streamline;
    CHECK(Streamline::validFrameCount(4, 0));
    CHECK_FALSE(Streamline::validFrameCount(4, 1));
    CHECK(Streamline::validFrameCount(2, 1));
    CHECK_FALSE(Streamline::validFrameCount(3, 1));
    CHECK(Streamline::validFrameCount(4, 3));
    CHECK_FALSE(Streamline::validFrameCount(0, 3));
    CHECK_FALSE(Streamline::validFrameCount(5, 0));
}
