// RmlUi integration: render interface that records the frame, file interface over the sandbox reader, input and element access.

#include "nova/ui/ui.h"

#include <algorithm>
#include <cstring>
#include <format>
#include <map>
#include <unordered_map>

#include <RmlUi/Core.h>
#include <RmlUi/Core/Elements/ElementFormControl.h>

#include "nova/asset/image.h"
#include "nova/core/log.h"

namespace nova::ui {
namespace {

struct Geometry {
    std::vector<Rml::Vertex> vertices;
    std::vector<int> indices;
};

struct OutVertex {
    float x, y, u, v;
    uint32_t color;
};
static_assert(sizeof(OutVertex) == 20);

struct TextureData {
    uint32_t width = 0, height = 0;
    std::vector<uint8_t> rgba;   // premultiplied
};

Rml::Input::KeyIdentifier keyOf(const std::string& n) {
    using K = Rml::Input::KeyIdentifier;
    if (n.size() == 1) {
        const char c = n[0];
        if (c >= 'A' && c <= 'Z') return static_cast<K>(K::KI_A + (c - 'A'));
        if (c >= 'a' && c <= 'z') return static_cast<K>(K::KI_A + (c - 'a'));
        if (c >= '0' && c <= '9') return static_cast<K>(K::KI_0 + (c - '0'));
    }
    static const std::unordered_map<std::string, K> table = {
        {"Space", K::KI_SPACE}, {"Return", K::KI_RETURN}, {"Escape", K::KI_ESCAPE}, {"Tab", K::KI_TAB}, {"Backspace", K::KI_BACK},
        {"Delete", K::KI_DELETE}, {"Left", K::KI_LEFT}, {"Right", K::KI_RIGHT}, {"Up", K::KI_UP}, {"Down", K::KI_DOWN},
        {"Home", K::KI_HOME}, {"End", K::KI_END}, {"PageUp", K::KI_PRIOR}, {"PageDown", K::KI_NEXT},
        {"Left Shift", K::KI_LSHIFT}, {"Right Shift", K::KI_RSHIFT}, {"Left Ctrl", K::KI_LCONTROL}, {"Right Ctrl", K::KI_RCONTROL},
    };
    auto it = table.find(n);
    if (it != table.end()) return it->second;
    if (n.size() >= 2 && n[0] == 'F') {
        const int f = std::atoi(n.c_str() + 1);
        if (f >= 1 && f <= 12) return static_cast<K>(K::KI_F1 + (f - 1));
    }
    return K::KI_UNKNOWN;
}

}  // namespace

struct Ui::Impl : Rml::RenderInterface, Rml::SystemInterface, Rml::FileInterface, Rml::EventListener {
    UiDesc desc;
    FileReader reader;
    Rml::Context* context = nullptr;
    double elapsed = 0.0;

    // Render interface state.
    std::unordered_map<uintptr_t, Geometry> geometries;
    uintptr_t nextGeometry = 1;
    std::unordered_map<uint32_t, TextureData> textures;
    uint32_t nextTexture = 1;
    std::vector<uint32_t> pendingTextures, releasedTextureIds;
    bool scissorOn = false;
    Rml::Rectanglei scissor;
    bool hasTransform = false;
    float transform[16] = {};
    std::vector<OutVertex> outVertices;
    std::vector<uint32_t> outIndices;
    std::vector<UiBatch> batches;

    // Files and fonts.
    struct OpenFile { std::vector<uint8_t> data; size_t pos = 0; };
    std::unordered_map<uintptr_t, OpenFile> files;
    uintptr_t nextFile = 1;
    std::vector<std::vector<uint8_t>> fontData;   // FreeType keeps pointers into the font files

    // Documents and events.
    std::map<uint32_t, Rml::ElementDocument*> documents;
    uint32_t nextDocument = 1;
    std::vector<UiEvent> events;
    int buttonsDown = 0;

    // ---- Rml::RenderInterface ----
    Rml::CompiledGeometryHandle CompileGeometry(Rml::Span<const Rml::Vertex> vertices, Rml::Span<const int> indices) override {
        Geometry g;
        g.vertices.assign(vertices.begin(), vertices.end());
        g.indices.assign(indices.begin(), indices.end());
        const uintptr_t h = nextGeometry++;
        geometries.emplace(h, std::move(g));
        return static_cast<Rml::CompiledGeometryHandle>(h);
    }
    void ReleaseGeometry(Rml::CompiledGeometryHandle geometry) override { geometries.erase(static_cast<uintptr_t>(geometry)); }

    void RenderGeometry(Rml::CompiledGeometryHandle geometry, Rml::Vector2f translation, Rml::TextureHandle texture) override {
        auto it = geometries.find(static_cast<uintptr_t>(geometry));
        if (it == geometries.end() || it->second.indices.empty()) return;
        const Geometry& g = it->second;
        const uint32_t tex = static_cast<uint32_t>(texture);
        UiBatch* batch = batches.empty() ? nullptr : &batches.back();
        const bool same = batch && batch->texture == tex && batch->scissor == scissorOn &&
                          (!scissorOn || (batch->x == scissor.Left() && batch->y == scissor.Top() && batch->width == scissor.Width() && batch->height == scissor.Height()));
        if (!same) {
            UiBatch b;
            b.texture = tex;
            b.indexStart = static_cast<uint32_t>(outIndices.size());
            b.scissor = scissorOn;
            if (scissorOn) { b.x = scissor.Left(); b.y = scissor.Top(); b.width = scissor.Width(); b.height = scissor.Height(); }
            batches.push_back(b);
            batch = &batches.back();
        }
        const uint32_t base = static_cast<uint32_t>(outVertices.size());
        for (const Rml::Vertex& v : g.vertices) {
            float x = v.position.x + translation.x, y = v.position.y + translation.y;
            if (hasTransform) {
                // Column-major 4x4; the 2D part and the translation (perspective is ignored).
                const float tx = transform[0] * x + transform[4] * y + transform[12];
                const float ty = transform[1] * x + transform[5] * y + transform[13];
                x = tx; y = ty;
            }
            OutVertex o;
            o.x = x; o.y = y; o.u = v.tex_coord.x; o.v = v.tex_coord.y;
            o.color = static_cast<uint32_t>(v.colour.red) | (static_cast<uint32_t>(v.colour.green) << 8) | (static_cast<uint32_t>(v.colour.blue) << 16) | (static_cast<uint32_t>(v.colour.alpha) << 24);
            outVertices.push_back(o);
        }
        for (int i : g.indices) outIndices.push_back(base + static_cast<uint32_t>(i));
        batch->indexCount += static_cast<uint32_t>(g.indices.size());
    }

    Rml::TextureHandle GenerateTexture(Rml::Span<const Rml::byte> source, Rml::Vector2i dims) override {
        TextureData t;
        t.width = static_cast<uint32_t>(dims.x);
        t.height = static_cast<uint32_t>(dims.y);
        t.rgba.assign(source.begin(), source.end());
        const uint32_t id = nextTexture++;
        textures.emplace(id, std::move(t));
        pendingTextures.push_back(id);
        return static_cast<Rml::TextureHandle>(id);
    }
    Rml::TextureHandle LoadTexture(Rml::Vector2i& dims, const Rml::String& source) override {
        auto bytes = reader(source);
        if (!bytes) {
            log::warn(err::UI_1, "ui", "cannot load image '{}': {}", source, bytes.error().message);
            return 0;
        }
        auto image = asset::decodeImageMemory(bytes.value(), source);
        if (!image || image.value().hdr) {
            log::warn(err::UI_1, "ui", "cannot decode image '{}'", source);
            return 0;
        }
        TextureData t;
        t.width = image.value().width;
        t.height = image.value().height;
        t.rgba = std::move(image.value().data);
        for (size_t i = 0; i + 3 < t.rgba.size(); i += 4) {   // premultiply
            const uint32_t a = t.rgba[i + 3];
            t.rgba[i] = static_cast<uint8_t>((t.rgba[i] * a + 127) / 255);
            t.rgba[i + 1] = static_cast<uint8_t>((t.rgba[i + 1] * a + 127) / 255);
            t.rgba[i + 2] = static_cast<uint8_t>((t.rgba[i + 2] * a + 127) / 255);
        }
        dims = {static_cast<int>(t.width), static_cast<int>(t.height)};
        const uint32_t id = nextTexture++;
        textures.emplace(id, std::move(t));
        pendingTextures.push_back(id);
        return static_cast<Rml::TextureHandle>(id);
    }
    void ReleaseTexture(Rml::TextureHandle texture) override {
        const uint32_t id = static_cast<uint32_t>(texture);
        if (textures.erase(id)) {
            releasedTextureIds.push_back(id);
            pendingTextures.erase(std::remove(pendingTextures.begin(), pendingTextures.end(), id), pendingTextures.end());
        }
    }
    void EnableScissorRegion(bool enable) override { scissorOn = enable; }
    void SetScissorRegion(Rml::Rectanglei region) override { scissor = region; }
    void SetTransform(const Rml::Matrix4f* t) override {
        hasTransform = t != nullptr;
        if (t) std::memcpy(transform, t->data(), sizeof(transform));
    }

    // ---- Rml::SystemInterface ----
    double GetElapsedTime() override { return elapsed; }
    bool LogMessage(Rml::Log::Type type, const Rml::String& message) override {
        switch (type) {
            case Rml::Log::LT_ERROR:
            case Rml::Log::LT_ASSERT: log::error(err::UI_1, "ui", "{}", message); break;
            case Rml::Log::LT_WARNING: log::warn(err::UI_1, "ui", "{}", message); break;
            default: log::info("ui", "{}", message); break;
        }
        return true;
    }

    // ---- Rml::FileInterface ----
    Rml::FileHandle Open(const Rml::String& path) override {
        auto bytes = reader(path);
        if (!bytes) return 0;
        const uintptr_t h = nextFile++;
        files[h] = OpenFile{std::move(bytes.value()), 0};
        return static_cast<Rml::FileHandle>(h);
    }
    void Close(Rml::FileHandle file) override { files.erase(static_cast<uintptr_t>(file)); }
    size_t Read(void* buffer, size_t size, Rml::FileHandle file) override {
        auto it = files.find(static_cast<uintptr_t>(file));
        if (it == files.end()) return 0;
        OpenFile& f = it->second;
        const size_t n = std::min(size, f.data.size() - f.pos);
        std::memcpy(buffer, f.data.data() + f.pos, n);
        f.pos += n;
        return n;
    }
    bool Seek(Rml::FileHandle file, long offset, int origin) override {
        auto it = files.find(static_cast<uintptr_t>(file));
        if (it == files.end()) return false;
        OpenFile& f = it->second;
        long base = origin == SEEK_SET ? 0 : origin == SEEK_CUR ? static_cast<long>(f.pos) : static_cast<long>(f.data.size());
        const long target = base + offset;
        if (target < 0 || target > static_cast<long>(f.data.size())) return false;
        f.pos = static_cast<size_t>(target);
        return true;
    }
    size_t Tell(Rml::FileHandle file) override {
        auto it = files.find(static_cast<uintptr_t>(file));
        return it == files.end() ? 0 : it->second.pos;
    }

    // ---- Rml::EventListener ----
    void ProcessEvent(Rml::Event& event) override {
        Rml::Element* target = event.GetTargetElement();
        while (target && target->GetId().empty()) target = target->GetParentNode();
        UiEvent e;
        e.type = event.GetType();
        e.element = target ? target->GetId() : std::string();
        if (e.type == "change") e.value = event.GetParameter<Rml::String>("value", "");
        else if (e.type == "keydown") e.value = std::to_string(event.GetParameter<int>("key_identifier", 0));
        if (target) {
            if (auto* doc = target->GetOwnerDocument()) {
                for (auto& [id, d] : documents) if (d == doc) e.document = id;
            }
        }
        events.push_back(std::move(e));
    }

    Rml::Element* element(uint32_t doc, const std::string& id) const {
        auto it = documents.find(doc);
        if (it == documents.end()) return nullptr;
        return id.empty() ? static_cast<Rml::Element*>(it->second) : it->second->GetElementById(id);
    }
};

Ui::Ui(const UiDesc& desc, FileReader reader) : impl_(std::make_unique<Impl>()) {
    Impl& d = *impl_;
    d.desc = desc;
    d.reader = std::move(reader);
    Rml::SetSystemInterface(&d);
    Rml::SetRenderInterface(&d);
    Rml::SetFileInterface(&d);
    if (!Rml::Initialise()) log::error(err::UI_1, "ui", "RmlUi failed to initialise");
    d.context = Rml::CreateContext("nova", Rml::Vector2i(static_cast<int>(desc.width), static_cast<int>(desc.height)));
    d.context->SetDensityIndependentPixelRatio(desc.dpRatio);
}

Ui::~Ui() {
    Impl& d = *impl_;
    if (d.context) {
        Rml::RemoveContext("nova");
        d.context = nullptr;
    }
    Rml::Shutdown();
}

void Ui::resize(const UiDesc& desc) {
    Impl& d = *impl_;
    d.desc = desc;
    d.context->SetDimensions(Rml::Vector2i(static_cast<int>(desc.width), static_cast<int>(desc.height)));
    d.context->SetDensityIndependentPixelRatio(desc.dpRatio);
}

Result<void> Ui::loadFont(const std::string& path, const std::string& family, bool fallback, bool bold, bool italic) {
    Impl& d = *impl_;
    auto bytes = d.reader(path);
    if (!bytes) return makeError(err::UI_1, std::format("cannot read font '{}': {}", path, bytes.error().message));
    d.fontData.push_back(std::move(bytes.value()));
    const auto& data = d.fontData.back();
    const bool ok = Rml::LoadFontFace(Rml::Span<const Rml::byte>(reinterpret_cast<const Rml::byte*>(data.data()), data.size()), family,
                                      italic ? Rml::Style::FontStyle::Italic : Rml::Style::FontStyle::Normal,
                                      bold ? Rml::Style::FontWeight::Bold : Rml::Style::FontWeight::Normal, fallback);
    if (!ok) {
        d.fontData.pop_back();
        return makeError(err::UI_1, std::format("'{}' is not a usable font file", path));
    }
    return {};
}

namespace {
// RmlUi elements are inline by default; documents expect the usual block elements and a readable default font.
const char* const kDefaultStyle =
    "<style>"
    "body, div, p, h1, h2, h3, h4, h5, h6, ul, ol, li, form, fieldset, section, header, footer, nav, article, aside, pre { display: block; }"
    "body { width: 100%; height: 100%; font-family: \"Segoe UI\"; font-size: 16dp; color: #ffffff; }"
    "h1 { font-size: 2em; font-weight: bold; } h2 { font-size: 1.5em; font-weight: bold; } h3 { font-size: 1.17em; font-weight: bold; }"
    "em { font-style: italic; } strong { font-weight: bold; }"
    "table { box-sizing: border-box; display: table; } tr { box-sizing: border-box; display: table-row; } td { box-sizing: border-box; display: table-cell; }"
    "thead, tbody, tfoot { display: table-row-group; } select { text-align: left; }"
    "</style>";

std::string withDefaultStyle(std::string rml) {
    auto findCi = [&](const char* needle) -> size_t {
        const std::string n = needle;
        for (size_t i = 0; i + n.size() <= rml.size(); ++i) {
            size_t k = 0;
            while (k < n.size() && std::tolower(static_cast<unsigned char>(rml[i + k])) == n[k]) ++k;
            if (k == n.size()) return i;
        }
        return std::string::npos;
    };
    if (size_t h = findCi("<head>"); h != std::string::npos) {
        rml.insert(h + 6, kDefaultStyle);
    } else if (size_t b = findCi("<body"); b != std::string::npos) {
        rml.insert(b, std::string("<head>") + kDefaultStyle + "</head>");
    } else if (size_t r = findCi("<rml>"); r != std::string::npos) {
        rml.insert(r + 5, std::string("<head>") + kDefaultStyle + "</head>");
    }
    return rml;
}
}  // namespace

Result<uint32_t> Ui::loadDocument(const std::string& source, bool isPath) {
    Impl& d = *impl_;
    std::string text = source;
    if (isPath) {
        auto bytes = d.reader(source);
        if (!bytes) return makeError(err::UI_1, std::format("cannot read the UI document '{}': {}", source, bytes.error().message));
        text.assign(bytes.value().begin(), bytes.value().end());
    }
    Rml::ElementDocument* doc = d.context->LoadDocumentFromMemory(withDefaultStyle(std::move(text)), isPath ? source : std::string("[document from memory]"));
    if (!doc) return makeError(err::UI_1, isPath ? std::format("cannot parse the UI document '{}' (see the log for the parse error)", source) : "cannot parse the UI document (see the log for the parse error)");
    for (const char* type : {"click", "dblclick", "change", "submit", "keydown", "focus", "blur"}) doc->AddEventListener(type, &d);
    doc->Show();
    const uint32_t id = d.nextDocument++;
    d.documents[id] = doc;
    return id;
}

Result<void> Ui::showDocument(uint32_t doc, bool show) {
    auto it = impl_->documents.find(doc);
    if (it == impl_->documents.end()) return makeError(err::HANDLE_1, std::format("UI document {} does not exist", doc));
    if (show) it->second->Show(); else it->second->Hide();
    return {};
}

Result<void> Ui::closeDocument(uint32_t doc) {
    auto it = impl_->documents.find(doc);
    if (it == impl_->documents.end()) return makeError(err::HANDLE_1, std::format("UI document {} does not exist", doc));
    it->second->Close();
    impl_->documents.erase(it);
    return {};
}

void Ui::update(double dt) {
    impl_->elapsed += dt;
    impl_->context->Update();
}

UiFrame Ui::render() {
    Impl& d = *impl_;
    d.outVertices.clear();
    d.outIndices.clear();
    d.batches.clear();
    d.scissorOn = false;
    d.hasTransform = false;
    d.context->Render();
    UiFrame f;
    f.vertexCount = static_cast<uint32_t>(d.outVertices.size());
    f.indexCount = static_cast<uint32_t>(d.outIndices.size());
    f.batches = d.batches;
    return f;
}

uint32_t Ui::readVertices(uint8_t* out, size_t capacity) const {
    const size_t n = std::min(capacity, impl_->outVertices.size() * sizeof(OutVertex));
    std::memcpy(out, impl_->outVertices.data(), n);
    return static_cast<uint32_t>(n / sizeof(OutVertex));
}
uint32_t Ui::readIndices(uint8_t* out, size_t capacity) const {
    const size_t n = std::min(capacity, impl_->outIndices.size() * 4);
    std::memcpy(out, impl_->outIndices.data(), n);
    return static_cast<uint32_t>(n / 4);
}

std::vector<UiTexture> Ui::newTextures() {
    std::vector<UiTexture> out;
    for (uint32_t id : impl_->pendingTextures) {
        auto it = impl_->textures.find(id);
        if (it != impl_->textures.end()) out.push_back({id, it->second.width, it->second.height});
    }
    impl_->pendingTextures.clear();
    return out;
}
std::vector<uint32_t> Ui::releasedTextures() {
    std::vector<uint32_t> out;
    out.swap(impl_->releasedTextureIds);
    return out;
}
Result<uint32_t> Ui::readTexture(uint32_t id, uint8_t* out, size_t capacity) const {
    auto it = impl_->textures.find(id);
    if (it == impl_->textures.end()) return makeError(err::HANDLE_1, std::format("UI texture {} does not exist", id));
    const size_t n = std::min(capacity, it->second.rgba.size());
    std::memcpy(out, it->second.rgba.data(), n);
    return static_cast<uint32_t>(n);
}

void Ui::mouseMove(int x, int y) { impl_->context->ProcessMouseMove(x, y, 0); }
void Ui::mouseButton(int button, bool down) {
    if (down) impl_->context->ProcessMouseButtonDown(button, 0); else impl_->context->ProcessMouseButtonUp(button, 0);
}
void Ui::mouseWheel(float dy) { impl_->context->ProcessMouseWheel(dy, 0); }
void Ui::key(const std::string& name, bool down) {
    const auto k = keyOf(name);
    if (k == Rml::Input::KI_UNKNOWN) return;
    if (down) impl_->context->ProcessKeyDown(k, 0); else impl_->context->ProcessKeyUp(k, 0);
}
void Ui::text(const std::string& utf8) { impl_->context->ProcessTextInput(utf8); }

std::vector<UiEvent> Ui::pollEvents() {
    std::vector<UiEvent> out;
    out.swap(impl_->events);
    return out;
}

Result<void> Ui::setInnerRml(uint32_t doc, const std::string& id, const std::string& rml) {
    Rml::Element* e = impl_->element(doc, id);
    if (!e) return makeError(err::UI_1, std::format("UI document {} has no element '{}'", doc, id));
    e->SetInnerRML(rml);
    return {};
}
Result<std::string> Ui::getInnerRml(uint32_t doc, const std::string& id) const {
    Rml::Element* e = impl_->element(doc, id);
    if (!e) return makeError(err::UI_1, std::format("UI document {} has no element '{}'", doc, id));
    return e->GetInnerRML();
}
Result<void> Ui::setProperty(uint32_t doc, const std::string& id, const std::string& name, const std::string& value) {
    Rml::Element* e = impl_->element(doc, id);
    if (!e) return makeError(err::UI_1, std::format("UI document {} has no element '{}'", doc, id));
    if (value.empty()) e->RemoveProperty(name);
    else if (!e->SetProperty(name, value)) return makeError(err::UI_1, std::format("'{}: {}' is not a valid style", name, value));
    return {};
}
Result<void> Ui::setAttribute(uint32_t doc, const std::string& id, const std::string& name, const std::string& value) {
    Rml::Element* e = impl_->element(doc, id);
    if (!e) return makeError(err::UI_1, std::format("UI document {} has no element '{}'", doc, id));
    e->SetAttribute(name, value);
    return {};
}
Result<void> Ui::setClass(uint32_t doc, const std::string& id, const std::string& cls, bool on) {
    Rml::Element* e = impl_->element(doc, id);
    if (!e) return makeError(err::UI_1, std::format("UI document {} has no element '{}'", doc, id));
    e->SetClass(cls, on);
    return {};
}
Result<std::string> Ui::getValue(uint32_t doc, const std::string& id) const {
    Rml::Element* e = impl_->element(doc, id);
    if (!e) return makeError(err::UI_1, std::format("UI document {} has no element '{}'", doc, id));
    if (auto* c = dynamic_cast<Rml::ElementFormControl*>(e)) return c->GetValue();
    return e->GetAttribute<Rml::String>("value", "");
}
Result<void> Ui::setValue(uint32_t doc, const std::string& id, const std::string& value) {
    Rml::Element* e = impl_->element(doc, id);
    if (!e) return makeError(err::UI_1, std::format("UI document {} has no element '{}'", doc, id));
    if (auto* c = dynamic_cast<Rml::ElementFormControl*>(e)) c->SetValue(value);
    else e->SetAttribute("value", value);
    return {};
}
UiBox Ui::box(uint32_t doc, const std::string& id) const {
    UiBox b;
    Rml::Element* e = impl_->element(doc, id);
    if (!e) return b;
    b.found = true;
    const float s = impl_->desc.dpRatio > 0 ? impl_->desc.dpRatio : 1.0f;
    b.x = e->GetAbsoluteLeft() / s;
    b.y = e->GetAbsoluteTop() / s;
    b.width = e->GetOffsetWidth() / s;
    b.height = e->GetOffsetHeight() / s;
    return b;
}
bool Ui::hovering() const {
    Rml::Element* hover = impl_->context->GetHoverElement();
    if (!hover) return false;
    // The document element itself (the empty background) does not count; any element inside it does.
    return hover->GetParentNode() != nullptr && hover->GetTagName() != "body";
}

bool Ui::wantsTextInput() const {
    Rml::Element* f = impl_->context->GetFocusElement();
    if (!f) return false;
    if (auto* c = dynamic_cast<Rml::ElementFormControl*>(f); c && c->IsDisabled()) return false;
    if (f->HasAttribute("readonly")) return false;
    const Rml::String& tag = f->GetTagName();
    if (tag == "textarea") return true;
    if (tag != "input") return false;
    const Rml::String type = f->GetAttribute<Rml::String>("type", "text");
    return type.empty() || type == "text" || type == "password" || type == "number" || type == "search" || type == "email" || type == "tel" || type == "url";
}

}  // namespace nova::ui
