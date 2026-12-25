#pragma once

// Native user interface API as seen by scripts (see gpu_api.h for the annotation rules). Types are in nova/ui/ui.h. The
// interface owns one independent document tree and render interface per surface. Document and texture ids are local to
// that surface.

#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"
#include "nova/ui/ui.h"

namespace nova::script::api {

void uiShutdown();

// @fn
/// Creates a surface and returns its handle. Use it for all UI calls. Fonts are shared until the last surface closes.
Result<uint64_t> uiInit(const ui::UiDesc& desc);

// @fn
/// Releases a surface and its documents; reusing the handle is an error. Script reload releases all surfaces.
Result<void> uiDispose(uint64_t surface);

// @fn
/// Changes the render target size and the density-independent pixel ratio (layout and text are redone at the new size).
Result<void> uiResize(uint64_t surface, const ui::UiDesc& desc);

// @fn
/// Loads a font file (ttf, otf, ttc). A path starting with "system:" names a file of the Windows font folder (for example "system:msyh.ttc").
Result<void> uiLoadFont(uint64_t surface, const std::string& path, const std::string& family, bool fallback, bool bold,
                        bool italic);

// @fn
/// Loads an RML document from text, or from a project path when `isPath`, and shows it. Returns the document id.
Result<uint32_t> uiLoadDocument(uint64_t surface, const std::string& source, bool isPath);

// @fn
/// Shows or hides a document.
Result<void> uiShowDocument(uint64_t surface, uint32_t doc, bool show);

// @fn
/// Closes a document.
Result<void> uiCloseDocument(uint64_t surface, uint32_t doc);

// @fn
/// Advances UI time (animations, transitions) by `dt` seconds and lays the documents out.
Result<void> uiUpdate(uint64_t surface, double dt);

// @fn
/// Collects the draw data of this frame (counts and batches); read the vertices and indices with uiReadVertices / uiReadIndices.
Result<ui::UiFrame> uiRender(uint64_t surface);

// @fn
/// Copies the frame's vertices (24 bytes each, see UiFrame) into `out`; returns the number of vertices written.
Result<uint32_t> uiReadVertices(uint64_t surface, std::span<uint8_t> out);

// @fn
/// Copies the frame's uint32 indices into `out`; returns the number of indices written.
Result<uint32_t> uiReadIndices(uint64_t surface, std::span<uint8_t> out);

// @fn
/// Textures created since the last call (font atlases, images): rgba8, premultiplied alpha; fetch the pixels with uiReadTexture.
Result<std::vector<ui::UiTexture>> uiNewTextures(uint64_t surface);

// @fn
/// Ids of the textures that are no longer used.
Result<std::vector<uint32_t>> uiReleasedTextures(uint64_t surface);

// @fn
/// Copies the pixels of texture `id` into `out`; returns the byte count.
Result<uint32_t> uiReadTexture(uint64_t surface, uint32_t id, std::span<uint8_t> out);

// @fn
/// Mouse position in pixels of the render target.
Result<void> uiMouseMove(uint64_t surface, int32_t x, int32_t y);

// @fn
/// Mouse button 0 (left), 1 (right), 2 (middle) pressed or released.
Result<void> uiMouseButton(uint64_t surface, int32_t button, bool down);

// @fn
/// Mouse wheel, positive scrolls down.
Result<void> uiMouseWheel(uint64_t surface, double dy);

// @fn
/// Key pressed or released, by SDL key name ("A", "Return", "Escape", "Left", ...).
Result<void> uiKey(uint64_t surface, const std::string& name, bool down);

// @fn
/// Typed text (UTF-8) for the focused input element.
Result<void> uiText(uint64_t surface, const std::string& utf8);

// @fn
/// Events since the last call: click, dblclick, change, submit, keydown, focus, blur on elements that have an id.
Result<std::vector<ui::UiEvent>> uiPollEvents(uint64_t surface);

// @fn
/// Replaces the content of an element with RML (an empty id means the document itself).
Result<void> uiSetInnerRml(uint64_t surface, uint32_t doc, const std::string& id, const std::string& rml);

// @fn
/// The RML content of an element.
Result<std::string> uiGetInnerRml(uint64_t surface, uint32_t doc, const std::string& id);

// @fn
/// Sets an inline style property (for example "width", "300dp"); an empty value removes it.
Result<void> uiSetProperty(uint64_t surface, uint32_t doc, const std::string& id, const std::string& name,
                           const std::string& value);

// @fn
/// Sets an attribute of an element.
Result<void> uiSetAttribute(uint64_t surface, uint32_t doc, const std::string& id, const std::string& name,
                            const std::string& value);

// @fn
/// Adds or removes a class of an element.
Result<void> uiSetClass(uint64_t surface, uint32_t doc, const std::string& id, const std::string& cls, bool on);

// @fn
/// The value of a form control (input, select, textarea).
Result<std::string> uiGetValue(uint64_t surface, uint32_t doc, const std::string& id);

// @fn
/// Sets the value of a form control.
Result<void> uiSetValue(uint64_t surface, uint32_t doc, const std::string& id, const std::string& value);

// @fn
/// The border box of an element in density-independent pixels (`found` is false when there is no such element).
Result<ui::UiBox> uiBox(uint64_t surface, uint32_t doc, const std::string& id);

// @fn
/// True while the mouse is over an element of the UI (the game should then ignore the click).
Result<bool> uiHovering(uint64_t surface);

// @fn
/// True while a text field (input of a text type, textarea) of the UI has the focus: typed text will go there, so the game should not also act on letter keys.
Result<bool> uiWantsText(uint64_t surface);

}  // namespace nova::script::api
