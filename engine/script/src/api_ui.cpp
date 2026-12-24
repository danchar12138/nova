// Implementations of the native UI API declared in api/ui_api.h.

#include <cmath>
#include <cstdlib>
#include <filesystem>
#include <format>
#include <fstream>
#include <iterator>
#include <memory>

#include "../api/asset_api.h"
#include "../api/ui_api.h"
#include "host_internal.h"
#include "nova/core/handle.h"

namespace nova::script::api {
namespace {
struct SurfaceTag;
using Surface = Handle<SurfaceTag>;
HandleTable<std::unique_ptr<ui::Ui>, SurfaceTag> surfaces;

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

bool validSize(const ui::UiDesc& desc) {
    return desc.width && desc.width <= 16384 && desc.height && desc.height <= 16384 && std::isfinite(desc.dpRatio) &&
           desc.dpRatio > 0;
}

Error stale(uint64_t surface) {
    return makeError(err::HANDLE_1, std::format("UI surface {} is invalid or disposed", surface));
}

template <typename F>
auto withUi(uint64_t surface, F&& call) -> decltype(call(std::declval<ui::Ui&>())) {
    auto* u = surfaces.get(Surface::fromBits(surface));
    if (!u)
        return stale(surface);
    return call(**u);
}
}  // namespace

void uiShutdown() {
    surfaces.clear();
}

Result<uint64_t> uiInit(const ui::UiDesc& desc) {
    if (!validSize(desc))
        return makeError(err::UI_1, "UI needs dimensions in 1..16384 and positive finite dpRatio");
    auto ui = std::make_unique<ui::Ui>(desc, readFile);
    if (!ui->valid())
        return makeError(err::UI_1, "could not create RmlUi context");
    return surfaces.create(std::move(ui)).bits();
}

Result<void> uiDispose(uint64_t surface) {
    if (!surfaces.destroy(Surface::fromBits(surface)))
        return stale(surface);
    return {};
}

Result<void> uiResize(uint64_t surface, const ui::UiDesc& desc) {
    return withUi(surface, [&](ui::Ui& u) -> Result<void> {
        if (!validSize(desc))
            return makeError(err::UI_1, "UI needs dimensions in 1..16384 and positive finite dpRatio");
        u.resize(desc);
        return {};
    });
}
Result<void> uiLoadFont(uint64_t surface, const std::string& path, const std::string& family, bool fallback, bool bold,
                        bool italic) {
    return withUi(surface, [&](ui::Ui& u) { return u.loadFont(path, family, fallback, bold, italic); });
}
Result<uint32_t> uiLoadDocument(uint64_t surface, const std::string& source, bool isPath) {
    return withUi(surface, [&](ui::Ui& u) { return u.loadDocument(source, isPath); });
}
Result<void> uiShowDocument(uint64_t surface, uint32_t doc, bool show) {
    return withUi(surface, [&](ui::Ui& u) { return u.showDocument(doc, show); });
}
Result<void> uiCloseDocument(uint64_t surface, uint32_t doc) {
    return withUi(surface, [&](ui::Ui& u) { return u.closeDocument(doc); });
}
Result<void> uiUpdate(uint64_t surface, double dt) {
    return withUi(surface, [&](ui::Ui& u) -> Result<void> {
        u.update(dt);
        return {};
    });
}
Result<ui::UiFrame> uiRender(uint64_t surface) {
    return withUi(surface, [&](ui::Ui& u) -> Result<ui::UiFrame> { return u.render(); });
}
Result<uint32_t> uiReadVertices(uint64_t surface, std::span<uint8_t> out) {
    return withUi(surface, [&](ui::Ui& u) -> Result<uint32_t> { return u.readVertices(out.data(), out.size()); });
}
Result<uint32_t> uiReadIndices(uint64_t surface, std::span<uint8_t> out) {
    return withUi(surface, [&](ui::Ui& u) -> Result<uint32_t> { return u.readIndices(out.data(), out.size()); });
}
Result<std::vector<ui::UiTexture>> uiNewTextures(uint64_t surface) {
    return withUi(surface, [&](ui::Ui& u) -> Result<std::vector<ui::UiTexture>> { return u.newTextures(); });
}
Result<std::vector<uint32_t>> uiReleasedTextures(uint64_t surface) {
    return withUi(surface, [&](ui::Ui& u) -> Result<std::vector<uint32_t>> { return u.releasedTextures(); });
}
Result<uint32_t> uiReadTexture(uint64_t surface, uint32_t id, std::span<uint8_t> out) {
    return withUi(surface, [&](ui::Ui& u) { return u.readTexture(id, out.data(), out.size()); });
}
Result<void> uiMouseMove(uint64_t surface, int32_t x, int32_t y) {
    return withUi(surface, [&](ui::Ui& u) -> Result<void> {
        u.mouseMove(x, y);
        return {};
    });
}
Result<void> uiMouseButton(uint64_t surface, int32_t button, bool down) {
    return withUi(surface, [&](ui::Ui& u) -> Result<void> {
        u.mouseButton(button, down);
        return {};
    });
}
Result<void> uiMouseWheel(uint64_t surface, double dy) {
    return withUi(surface, [&](ui::Ui& u) -> Result<void> {
        u.mouseWheel(static_cast<float>(dy));
        return {};
    });
}
Result<void> uiKey(uint64_t surface, const std::string& name, bool down) {
    return withUi(surface, [&](ui::Ui& u) -> Result<void> {
        u.key(name, down);
        return {};
    });
}
Result<void> uiText(uint64_t surface, const std::string& utf8) {
    return withUi(surface, [&](ui::Ui& u) -> Result<void> {
        u.text(utf8);
        return {};
    });
}
Result<std::vector<ui::UiEvent>> uiPollEvents(uint64_t surface) {
    return withUi(surface, [&](ui::Ui& u) -> Result<std::vector<ui::UiEvent>> { return u.pollEvents(); });
}
Result<void> uiSetInnerRml(uint64_t surface, uint32_t doc, const std::string& id, const std::string& rml) {
    return withUi(surface, [&](ui::Ui& u) { return u.setInnerRml(doc, id, rml); });
}
Result<std::string> uiGetInnerRml(uint64_t surface, uint32_t doc, const std::string& id) {
    return withUi(surface, [&](ui::Ui& u) { return u.getInnerRml(doc, id); });
}
Result<void> uiSetProperty(uint64_t surface, uint32_t doc, const std::string& id, const std::string& name,
                           const std::string& value) {
    return withUi(surface, [&](ui::Ui& u) { return u.setProperty(doc, id, name, value); });
}
Result<void> uiSetAttribute(uint64_t surface, uint32_t doc, const std::string& id, const std::string& name,
                            const std::string& value) {
    return withUi(surface, [&](ui::Ui& u) { return u.setAttribute(doc, id, name, value); });
}
Result<void> uiSetClass(uint64_t surface, uint32_t doc, const std::string& id, const std::string& cls, bool on) {
    return withUi(surface, [&](ui::Ui& u) { return u.setClass(doc, id, cls, on); });
}
Result<std::string> uiGetValue(uint64_t surface, uint32_t doc, const std::string& id) {
    return withUi(surface, [&](ui::Ui& u) { return u.getValue(doc, id); });
}
Result<void> uiSetValue(uint64_t surface, uint32_t doc, const std::string& id, const std::string& value) {
    return withUi(surface, [&](ui::Ui& u) { return u.setValue(doc, id, value); });
}
Result<ui::UiBox> uiBox(uint64_t surface, uint32_t doc, const std::string& id) {
    return withUi(surface, [&](ui::Ui& u) -> Result<ui::UiBox> { return u.box(doc, id); });
}
Result<bool> uiWantsText(uint64_t surface) {
    return withUi(surface, [&](ui::Ui& u) -> Result<bool> { return u.wantsTextInput(); });
}
Result<bool> uiHovering(uint64_t surface) {
    return withUi(surface, [&](ui::Ui& u) -> Result<bool> { return u.hovering(); });
}

}  // namespace nova::script::api
