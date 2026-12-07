#pragma once

// Native user interface API as seen by scripts (see gpu_api.h for the annotation rules). Types are in nova/ui/ui.h. The interface
// is one RmlUi context per process; uiShutdown removes it (hot reload does this automatically). lib/nova/ui.ts draws the result.

#include <cstdint>
#include <span>
#include <string>
#include <vector>

#include "nova/core/result.h"
#include "nova/ui/ui.h"

namespace nova::script::api {

void uiShutdown();

// @fn
/// Creates the UI context for a render target of `desc.width` x `desc.height` pixels.
Result<void> uiInit(const ui::UiDesc& desc);

// @fn
/// Changes the render target size and the density-independent pixel ratio (layout and text are redone at the new size).
Result<void> uiResize(const ui::UiDesc& desc);

// @fn
/// Loads a font file (ttf, otf, ttc). A path starting with "system:" names a file of the Windows font folder (for example "system:msyh.ttc").
Result<void> uiLoadFont(const std::string& path, const std::string& family, bool fallback, bool bold, bool italic);

// @fn
/// Loads an RML document from text, or from a project path when `isPath`, and shows it. Returns the document id.
Result<uint32_t> uiLoadDocument(const std::string& source, bool isPath);

// @fn
/// Shows or hides a document.
Result<void> uiShowDocument(uint32_t doc, bool show);

// @fn
/// Closes a document.
Result<void> uiCloseDocument(uint32_t doc);

// @fn
/// Advances UI time (animations, transitions) by `dt` seconds and lays the documents out.
Result<void> uiUpdate(double dt);

// @fn
/// Collects the draw data of this frame (counts and batches); read the vertices and indices with uiReadVertices / uiReadIndices.
Result<ui::UiFrame> uiRender();

// @fn
/// Copies the frame's vertices (20 bytes each) into `out`; returns the number of vertices written.
Result<uint32_t> uiReadVertices(std::span<uint8_t> out);

// @fn
/// Copies the frame's uint32 indices into `out`; returns the number of indices written.
Result<uint32_t> uiReadIndices(std::span<uint8_t> out);

// @fn
/// Textures created since the last call (font atlases, images): rgba8, premultiplied alpha; fetch the pixels with uiReadTexture.
Result<std::vector<ui::UiTexture>> uiNewTextures();

// @fn
/// Ids of the textures that are no longer used.
Result<std::vector<uint32_t>> uiReleasedTextures();

// @fn
/// Copies the pixels of texture `id` into `out`; returns the byte count.
Result<uint32_t> uiReadTexture(uint32_t id, std::span<uint8_t> out);

// @fn
/// Mouse position in pixels of the render target.
Result<void> uiMouseMove(int32_t x, int32_t y);

// @fn
/// Mouse button 0 (left), 1 (right), 2 (middle) pressed or released.
Result<void> uiMouseButton(int32_t button, bool down);

// @fn
/// Mouse wheel, positive scrolls down.
Result<void> uiMouseWheel(double dy);

// @fn
/// Key pressed or released, by SDL key name ("A", "Return", "Escape", "Left", ...).
Result<void> uiKey(const std::string& name, bool down);

// @fn
/// Typed text (UTF-8) for the focused input element.
Result<void> uiText(const std::string& utf8);

// @fn
/// Events since the last call: click, dblclick, change, submit, keydown, focus, blur on elements that have an id.
Result<std::vector<ui::UiEvent>> uiPollEvents();

// @fn
/// Replaces the content of an element with RML (an empty id means the document itself).
Result<void> uiSetInnerRml(uint32_t doc, const std::string& id, const std::string& rml);

// @fn
/// The RML content of an element.
Result<std::string> uiGetInnerRml(uint32_t doc, const std::string& id);

// @fn
/// Sets an inline style property (for example "width", "300dp"); an empty value removes it.
Result<void> uiSetProperty(uint32_t doc, const std::string& id, const std::string& name, const std::string& value);

// @fn
/// Sets an attribute of an element.
Result<void> uiSetAttribute(uint32_t doc, const std::string& id, const std::string& name, const std::string& value);

// @fn
/// Adds or removes a class of an element.
Result<void> uiSetClass(uint32_t doc, const std::string& id, const std::string& cls, bool on);

// @fn
/// The value of a form control (input, select, textarea).
Result<std::string> uiGetValue(uint32_t doc, const std::string& id);

// @fn
/// Sets the value of a form control.
Result<void> uiSetValue(uint32_t doc, const std::string& id, const std::string& value);

// @fn
/// The border box of an element in density-independent pixels (`found` is false when there is no such element).
Result<ui::UiBox> uiBox(uint32_t doc, const std::string& id);

// @fn
/// True while the mouse is over an element of the UI (the game should then ignore the click).
Result<bool> uiHovering();

// @fn
/// True while a text field (input of a text type, textarea) of the UI has the focus: typed text will go there, so the game should not also act on letter keys.
Result<bool> uiWantsText();

}  // namespace nova::script::api
