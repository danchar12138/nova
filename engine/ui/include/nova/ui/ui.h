#pragma once

// User interface: RmlUi documents with FreeType text. The module lays the documents out and turns
// each frame into one vertex list, one index list and a list of batches (texture + scissor); drawing is done by
// lib/nova/ui.ts. Game thread only. Structs marked `// @struct` are script-visible (tools/bindgen).

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "nova/core/result.h"

namespace nova::ui {

// @struct
struct UiDesc {
    uint32_t width = 1280;                  // render target size in pixels
    uint32_t height = 720;
    float dpRatio = 1.0f;                   // density-independent pixels to pixels: 4 draws everything four times as large and re-rasterizes text
};

// @struct
struct UiBatch {
    uint32_t texture = 0;                   // 0: untextured
    uint32_t indexStart = 0;
    uint32_t indexCount = 0;
    bool scissor = false;
    int32_t x = 0;                          // scissor rectangle in pixels
    int32_t y = 0;
    int32_t width = 0;
    int32_t height = 0;
};

// @struct
struct UiFrame {
    uint32_t vertexCount = 0;               // 20 bytes each: x, y, u, v (float32), colour (rgba8, premultiplied alpha)
    uint32_t indexCount = 0;                // uint32
    std::vector<UiBatch> batches;
};

// @struct
struct UiTexture {
    uint32_t id = 0;
    uint32_t width = 0;
    uint32_t height = 0;                    // rgba8, premultiplied alpha
};

// @struct
struct UiEvent {
    std::string type;                       // click | dblclick | change | submit | keydown | focus | blur
    std::string element;                    // id of the element (or of its nearest ancestor with an id)
    std::string value;                      // change: the new value; keydown: the key
    uint32_t document = 0;
};

// @struct
struct UiBox {
    float x = 0;                            // border box in density-independent pixels
    float y = 0;
    float width = 0;
    float height = 0;
    bool found = false;
};

using FileReader = std::function<Result<std::vector<uint8_t>>(const std::string& path)>;

class Ui {
public:
    /// `reader` loads the files that fonts, documents, style sheets and images refer to (the project sandbox).
    Ui(const UiDesc& desc, FileReader reader);
    ~Ui();
    Ui(const Ui&) = delete;
    Ui& operator=(const Ui&) = delete;

    bool valid() const;
    void resize(const UiDesc& desc);
    Result<void> loadFont(const std::string& path, const std::string& family, bool fallback, bool bold, bool italic);
    /// `source` is RML text, or a path when `isPath`. Returns the document id.
    Result<uint32_t> loadDocument(const std::string& source, bool isPath);
    Result<void> showDocument(uint32_t doc, bool show);
    Result<void> closeDocument(uint32_t doc);
    void update(double dt);
    /// Lays out and collects this frame's draw data; read it with readVertices / readIndices.
    UiFrame render();
    uint32_t readVertices(uint8_t* out, size_t capacity) const;
    uint32_t readIndices(uint8_t* out, size_t capacity) const;
    /// Textures created since the last call (fonts, images) and the ids released since the last call.
    std::vector<UiTexture> newTextures();
    std::vector<uint32_t> releasedTextures();
    Result<uint32_t> readTexture(uint32_t id, uint8_t* out, size_t capacity) const;

    void mouseMove(int x, int y);
    void mouseButton(int button, bool down);
    void mouseWheel(float dy);
    void key(const std::string& name, bool down);
    void text(const std::string& utf8);
    std::vector<UiEvent> pollEvents();

    Result<void> setInnerRml(uint32_t doc, const std::string& id, const std::string& rml);
    Result<std::string> getInnerRml(uint32_t doc, const std::string& id) const;
    Result<void> setProperty(uint32_t doc, const std::string& id, const std::string& name, const std::string& value);
    Result<void> setAttribute(uint32_t doc, const std::string& id, const std::string& name, const std::string& value);
    Result<void> setClass(uint32_t doc, const std::string& id, const std::string& cls, bool on);
    Result<std::string> getValue(uint32_t doc, const std::string& id) const;
    Result<void> setValue(uint32_t doc, const std::string& id, const std::string& value);
    UiBox box(uint32_t doc, const std::string& id) const;
    /// True while the mouse pointer is over any interactive element of the UI (so the game can ignore the click).
    bool hovering() const;
    /// True while a text field (input of a text type, textarea; not disabled) has the focus: the window should deliver typed text.
    bool wantsTextInput() const;

private:
    struct Impl;
    Impl& active() const;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nova::ui
