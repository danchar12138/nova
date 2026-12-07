// Implementations of the native UI API declared in api/ui_api.h.

#include "../api/ui_api.h"

#include <cstdlib>
#include <filesystem>
#include <format>
#include <fstream>
#include <iterator>
#include <memory>

#include "../api/asset_api.h"
#include "host_internal.h"

namespace nova::script::api {
namespace {
std::unique_ptr<ui::Ui> g_ui;

Result<std::vector<uint8_t>> readFile(const std::string& path) {
    if (path.starts_with("system:")) {
        // A font of the Windows font folder: the one place outside the project sandbox the UI may read from.
        const char* windir = std::getenv("WINDIR");
        const std::filesystem::path p = std::filesystem::path(windir ? windir : "C:/Windows") / "Fonts" / path.substr(7);
        std::ifstream f(p, std::ios::binary);
        if (!f) return makeError(err::UI_1, std::format("system font '{}' not found in the Windows font folder", path.substr(7)));
        return std::vector<uint8_t>((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    }
    return fsRead(path);
}

Result<ui::Ui*> need() {
    if (!g_ui) return makeError(err::UI_1, "the UI is not initialised: call uiInit first (new UI(...) in lib/nova/ui.ts does)");
    return g_ui.get();
}

// Runs `call` on the UI, or returns the "not initialised" error.
template <typename F>
auto withUi(F&& call) -> decltype(call(std::declval<ui::Ui&>())) {
    auto u = need();
    if (!u) return u.error();
    return call(*u.value());
}
}  // namespace

void uiShutdown() { g_ui.reset(); }

Result<void> uiInit(const ui::UiDesc& desc) {
    g_ui.reset();
    g_ui = std::make_unique<ui::Ui>(desc, readFile);
    return {};
}
Result<void> uiResize(const ui::UiDesc& desc) { return withUi([&](ui::Ui& u) -> Result<void> { u.resize(desc); return {}; }); }
Result<void> uiLoadFont(const std::string& path, const std::string& family, bool fallback, bool bold, bool italic) {
    return withUi([&](ui::Ui& u) { return u.loadFont(path, family, fallback, bold, italic); });
}
Result<uint32_t> uiLoadDocument(const std::string& source, bool isPath) { return withUi([&](ui::Ui& u) { return u.loadDocument(source, isPath); }); }
Result<void> uiShowDocument(uint32_t doc, bool show) { return withUi([&](ui::Ui& u) { return u.showDocument(doc, show); }); }
Result<void> uiCloseDocument(uint32_t doc) { return withUi([&](ui::Ui& u) { return u.closeDocument(doc); }); }
Result<void> uiUpdate(double dt) { return withUi([&](ui::Ui& u) -> Result<void> { u.update(dt); return {}; }); }
Result<ui::UiFrame> uiRender() { return withUi([&](ui::Ui& u) -> Result<ui::UiFrame> { return u.render(); }); }
Result<uint32_t> uiReadVertices(std::span<uint8_t> out) { return withUi([&](ui::Ui& u) -> Result<uint32_t> { return u.readVertices(out.data(), out.size()); }); }
Result<uint32_t> uiReadIndices(std::span<uint8_t> out) { return withUi([&](ui::Ui& u) -> Result<uint32_t> { return u.readIndices(out.data(), out.size()); }); }
Result<std::vector<ui::UiTexture>> uiNewTextures() { return withUi([&](ui::Ui& u) -> Result<std::vector<ui::UiTexture>> { return u.newTextures(); }); }
Result<std::vector<uint32_t>> uiReleasedTextures() { return withUi([&](ui::Ui& u) -> Result<std::vector<uint32_t>> { return u.releasedTextures(); }); }
Result<uint32_t> uiReadTexture(uint32_t id, std::span<uint8_t> out) { return withUi([&](ui::Ui& u) { return u.readTexture(id, out.data(), out.size()); }); }
Result<void> uiMouseMove(int32_t x, int32_t y) { return withUi([&](ui::Ui& u) -> Result<void> { u.mouseMove(x, y); return {}; }); }
Result<void> uiMouseButton(int32_t button, bool down) { return withUi([&](ui::Ui& u) -> Result<void> { u.mouseButton(button, down); return {}; }); }
Result<void> uiMouseWheel(double dy) { return withUi([&](ui::Ui& u) -> Result<void> { u.mouseWheel(static_cast<float>(dy)); return {}; }); }
Result<void> uiKey(const std::string& name, bool down) { return withUi([&](ui::Ui& u) -> Result<void> { u.key(name, down); return {}; }); }
Result<void> uiText(const std::string& utf8) { return withUi([&](ui::Ui& u) -> Result<void> { u.text(utf8); return {}; }); }
Result<std::vector<ui::UiEvent>> uiPollEvents() { return withUi([&](ui::Ui& u) -> Result<std::vector<ui::UiEvent>> { return u.pollEvents(); }); }
Result<void> uiSetInnerRml(uint32_t doc, const std::string& id, const std::string& rml) { return withUi([&](ui::Ui& u) { return u.setInnerRml(doc, id, rml); }); }
Result<std::string> uiGetInnerRml(uint32_t doc, const std::string& id) { return withUi([&](ui::Ui& u) { return u.getInnerRml(doc, id); }); }
Result<void> uiSetProperty(uint32_t doc, const std::string& id, const std::string& name, const std::string& value) {
    return withUi([&](ui::Ui& u) { return u.setProperty(doc, id, name, value); });
}
Result<void> uiSetAttribute(uint32_t doc, const std::string& id, const std::string& name, const std::string& value) {
    return withUi([&](ui::Ui& u) { return u.setAttribute(doc, id, name, value); });
}
Result<void> uiSetClass(uint32_t doc, const std::string& id, const std::string& cls, bool on) { return withUi([&](ui::Ui& u) { return u.setClass(doc, id, cls, on); }); }
Result<std::string> uiGetValue(uint32_t doc, const std::string& id) { return withUi([&](ui::Ui& u) { return u.getValue(doc, id); }); }
Result<void> uiSetValue(uint32_t doc, const std::string& id, const std::string& value) { return withUi([&](ui::Ui& u) { return u.setValue(doc, id, value); }); }
Result<ui::UiBox> uiBox(uint32_t doc, const std::string& id) { return withUi([&](ui::Ui& u) -> Result<ui::UiBox> { return u.box(doc, id); }); }
Result<bool> uiWantsText() { return withUi([&](ui::Ui& u) -> Result<bool> { return u.wantsTextInput(); }); }
Result<bool> uiHovering() { return withUi([&](ui::Ui& u) -> Result<bool> { return u.hovering(); }); }

}  // namespace nova::script::api
