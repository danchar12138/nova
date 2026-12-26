#include <doctest/doctest.h>

#include <filesystem>
#include <fstream>

#include "nova/platform/system.h"
#include "nova/script/host.h"
#include "nova/script/sourcemap.h"

using namespace nova;
namespace fs = std::filesystem;

TEST_CASE("source maps decode VLQ mappings") {
    // Generated line 1: "var a=1;" maps column 0 to src line 1 col 0 and column 4 to src line 1 col 6 (name "a").
    const char* json = R"({"version":3,"sources":["a.ts"],"names":["a"],"mappings":"AAAA,IAAMA"})";
    script::SourceMap map;
    REQUIRE(map.parse(json, "C:/proj/out"));
    auto first = map.lookup(1, 1);
    if (!first) {
        FAIL("expected first source mapping");
        return;
    }
    CHECK(first->file == "C:/proj/out/a.ts");
    CHECK(first->line == 1);
    CHECK(first->column == 1);
    auto second = map.lookup(1, 6);
    if (!second) {
        FAIL("expected second source mapping");
        return;
    }
    CHECK(second->column == 7);
    CHECK(second->name == "a");
    CHECK_FALSE(map.lookup(5, 1).has_value());
    REQUIRE(map.parse(R"({"sources":["%E6%A3%AE%20%2520.ts"],"mappings":"AAAA"})", "C:/proj/out"));
    const auto encoded = map.lookup(1, 1);
    CHECK((encoded && encoded->file == "C:/proj/out/森 %20.ts"));
    script::SourceMap bad;
    CHECK_FALSE(bad.parse("not json", "."));
}

TEST_CASE("script host evaluates JavaScript with the standard globals") {
    script::HostConfig cfg;
    cfg.projectDir = fs::temp_directory_path() / "nova-test-script";
    cfg.exeDir = platform::exeDir();
    cfg.libDir = fs::path(NOVA_TEST_DATA_DIR).parent_path().parent_path() / "engine";
    cfg.watch = false;
    cfg.exposeGc = true;
    fs::create_directories(cfg.projectDir);
    auto created = script::Host::create(cfg, {});
    REQUIRE(created.ok());
    auto host = created.takeValue();

    auto sum = host->eval("[1, 2, 3].reduce((a, b) => a + b, 0)");
    REQUIRE(sum.ok());
    CHECK(sum.value() == "6");

    auto enc = host->eval("new TextDecoder().decode(new TextEncoder().encode('héllo 中文'))");
    REQUIRE(enc.ok());
    CHECK(enc.value() == "héllo 中文");

    auto cloned =
        host->eval("const o = {a:[1,{b:2}]}; const c = structuredClone(o); c.a[1].b = 3; o.a[1].b + ',' + c.a[1].b");
    REQUIRE(cloned.ok());
    CHECK(cloned.value() == "2,3");

    auto timers = host->eval("let hits = 0; setTimeout(() => hits++, 10); __novaTick(0.005); __novaTick(0.006); hits");
    REQUIRE(timers.ok());
    CHECK(timers.value() == "1");

    auto thrown = host->eval("throw new RangeError('boom')");
    REQUIRE_FALSE(thrown.ok());
    CHECK(thrown.error().message.find("RangeError: boom") != std::string::npos);

    REQUIRE(host->eval("Promise.reject('handled').catch(() => {})").ok());
    REQUIRE(host->eval("let sizes = []; globalThis.__nova = {resize:(w,h)=>sizes.push([w,h])}; "
                       "setTimeout(() => sizes.push('timer'), 1)")
                .ok());
    host->tick(0.01, 1, "[]", 840, 480);
    host->tick(0.01, 2, "[]", 840, 480);
    auto sizes = host->eval("JSON.stringify(sizes)");
    REQUIRE(sizes.ok());
    CHECK(sizes.value() == R"([[840,480],"timer"])");
    CHECK_FALSE(host->faulted());
    REQUIRE(host->eval("Promise.reject('unhandled')").ok());
    host->tick(0.01, 3);
    CHECK(host->faulted());
    CHECK(host->lastCallbackFailure().find("unhandled") != std::string::npos);
    auto syntax = host->eval("let = ;");
    CHECK_FALSE(syntax.ok());
    std::error_code ec;
    fs::remove_all(cfg.projectDir, ec);
}
