#include <doctest/doctest.h>

#include "nova/ui/ui.h"

using namespace nova;

TEST_CASE("UI preserves project layout without injecting style or requesting fonts") {
    unsigned reads = 0;
    ui::Ui context({128, 64, 1.0f}, [&](const std::string&) -> Result<std::vector<uint8_t>> {
        ++reads;
        return makeError(err::UI_1, "this document has no external inputs");
    });
    auto document = context.loadDocument(
        R"(<rml><head></head><body><div id="a" style="width:13px;height:9px;"></div><div id="b" style="width:13px;height:9px;"></div></body></rml>)",
        false);
    REQUIRE(document.ok());
    context.update(0);
    const auto a = context.box(document.value(), "a");
    const auto b = context.box(document.value(), "b");
    REQUIRE(a.found);
    REQUIRE(b.found);
    CHECK(a.y == doctest::Approx(b.y));
    CHECK(a.width == doctest::Approx(0));
    CHECK(reads == 0);

    REQUIRE(context.setProperty(document.value(), "a", "display", "block").ok());
    REQUIRE(context.setProperty(document.value(), "b", "display", "block").ok());
    context.update(0);
    const auto authoredA = context.box(document.value(), "a");
    const auto authoredB = context.box(document.value(), "b");
    CHECK(authoredA.width == doctest::Approx(13));
    CHECK(authoredA.height == doctest::Approx(9));
    CHECK(authoredB.y >= authoredA.y + authoredA.height);
    CHECK(reads == 0);
}
