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

TEST_CASE("UI layout queries keep dp and pixel dimensions distinct after resizing") {
    ui::Ui context({160, 80, 1.0f}, [](const std::string&) -> Result<std::vector<uint8_t>> {
        return makeError(err::UI_1, "no external inputs");
    });
    auto doc = context.loadDocument(
        R"(<rml><head></head><body><div id="a" style="display:block;width:40dp;height:12dp;"></div><div id="b" style="display:block;width:40px;height:12px;"></div></body></rml>)",
        false);
    REQUIRE(doc.ok());
    for (const float ratio : {1.0f, 2.0f, 1.5f, 1.0f}) {
        context.resize({320, 160, ratio});
        context.update(0);
        const auto a = context.box(doc.value(), "a");
        const auto b = context.box(doc.value(), "b");
        REQUIRE(a.found);
        REQUIRE(b.found);
        CHECK(a.width == doctest::Approx(40));
        CHECK(a.height == doctest::Approx(12));
        CHECK(b.width * ratio == doctest::Approx(40));
        CHECK(b.height * ratio == doctest::Approx(12));
        CHECK(b.y == doctest::Approx(a.y + a.height));
        CHECK_FALSE(context.box(doc.value(), "missing").found);
    }
}

TEST_CASE("UI preserves homogeneous perspective transforms") {
    ui::Ui context({160, 80, 1.0f}, [](const std::string&) -> Result<std::vector<uint8_t>> {
        return makeError(err::UI_1, "no external inputs");
    });
    auto doc = context.loadDocument(
        R"(<rml><head></head><body><div style="display:block;width:40px;height:20px;transform:perspective(100px) rotateX(30deg);background-color:#fff;"></div></body></rml>)",
        false);
    REQUIRE(doc.ok());
    context.update(0);
    const auto frame = context.render();
    REQUIRE(frame.vertexCount > 0);
    struct Vertex {
        float x, y, u, v;
        uint32_t color;
        float w;
    };
    static_assert(sizeof(Vertex) == 24);
    std::vector<Vertex> vertices(frame.vertexCount);
    REQUIRE(context.readVertices(reinterpret_cast<uint8_t*>(vertices.data()), vertices.size() * sizeof(Vertex)) ==
            frame.vertexCount);
    // Around (20,10), z = (y - 10) sin(30 deg) and w = 1 - z / 100.
    bool nearEdge = false, farEdge = false;
    for (const auto& v : vertices) {
        nearEdge |= v.w == doctest::Approx(0.95f) && v.x == doctest::Approx(39.0f);
        farEdge |= v.w == doctest::Approx(1.05f) && v.x == doctest::Approx(41.0f);
    }
    CHECK(nearEdge);
    CHECK(farEdge);
}
