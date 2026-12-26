#include <doctest/doctest.h>

#include <chrono>
#include <filesystem>
#include <fstream>
#include <nlohmann/json.hpp>
#include <string>

#include "nova/core/handle.h"
#include "nova/core/log.h"
#include "nova/core/result.h"

using namespace nova;

TEST_CASE("Result carries a value or an error with a code") {
    Result<int> ok = 42;
    CHECK(ok.ok());
    CHECK(ok.value() == 42);

    Result<int> bad = makeError(err::APP_1, "bad option");
    CHECK_FALSE(bad.ok());
    CHECK(bad.error().code == &err::APP_1);
    CHECK(bad.error().describe().find("NV-APP-0001") == 0);

    Result<void> v;
    CHECK(v.ok());
    Result<void> vb = makeError(err::IO_1, "io");
    CHECK_FALSE(vb.ok());
}

TEST_CASE("error codes format as NV-CAT-NNNN") {
    CHECK(err::ENV_1.str() == "NV-ENV-0001");
    CHECK(err::GPU_2.str() == "NV-GPU-0002");
}

namespace {
struct TestTag {};
using TestHandle = Handle<TestTag>;
}  // namespace

TEST_CASE("generational handles reject stale references") {
    HandleTable<int, TestTag> table;
    CHECK_FALSE(TestHandle{}.valid());
    TestHandle a = table.create(7);
    CHECK(a.valid());
    REQUIRE(table.get(a) != nullptr);
    CHECK(*table.get(a) == 7);
    CHECK(table.liveCount() == 1);

    CHECK(table.destroy(a));
    CHECK(table.get(a) == nullptr);  // stale
    CHECK_FALSE(table.destroy(a));   // double destroy is detected
    CHECK(table.liveCount() == 0);

    TestHandle b = table.create(9);  // reuses the slot with a new generation
    CHECK(b.index == a.index);
    CHECK(b.generation != a.generation);
    CHECK(table.get(a) == nullptr);
    CHECK(*table.get(b) == 9);
    CHECK(TestHandle::fromBits(b.bits()) == b);
    const TestHandle c = table.create(10);
    table.clear();
    CHECK(table.liveCount() == 0);
    table.create(11);
    table.create(12);
    CHECK(table.get(b) == nullptr);
    CHECK(table.get(c) == nullptr);
}

TEST_CASE("jsonEscape produces valid JSON strings") {
    const std::string nasty = std::string("quote\" back\\slash\nnewline\ttab\x01 ctl \xE4\xB8\xAD");
    auto parsed = nlohmann::json::parse("\"" + log::jsonEscape(nasty) + "\"");
    CHECK(parsed.get<std::string>() == nasty);
}

TEST_CASE("log lines are valid JSONL with the documented fields") {
    namespace fs = std::filesystem;
    fs::path dir = fs::temp_directory_path() /
                   ("nova-test-log-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    log::Config cfg;
    cfg.runDir = dir;
    cfg.echoInfo = false;
    log::init(cfg);
    log::setFrame(12);
    log::info("test", "hello {} \"quoted\"", 5);
    log::warn(err::GPU_2, "test", "something odd");
    log::shutdown();

    std::ifstream in(dir / "logs" / "latest.jsonl");
    REQUIRE(in.good());
    std::string line;
    int lines = 0;
    bool sawWarn = false;
    while (std::getline(in, line)) {
        auto j = nlohmann::json::parse(line);
        for (const char* key : {"t", "f", "lvl", "cat", "msg"}) CHECK(j.contains(key));
        if (j["lvl"] == "warn") {
            sawWarn = true;
            CHECK(j["code"] == "NV-GPU-0002");
            CHECK(j.contains("hint"));
        }
        if (j["cat"] == "test" && j["lvl"] == "info") {
            CHECK(j["msg"] == "hello 5 \"quoted\"");
            CHECK(j["f"] == 12);
        }
        ++lines;
    }
    CHECK(lines >= 2);
    CHECK(sawWarn);
    std::error_code ec;
    fs::remove_all(dir, ec);
}
