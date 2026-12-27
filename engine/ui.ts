// User interface: HTML/CSS-like documents (RML, RmlUi) with FreeType text, drawn into the renderer's UI layer.
// `ui.frame(dt)` advances animations, draws, and installs the result as `renderer.ui`
// (so the upscaler and frame generation see it as a separate layer). Automatic before `renderer.render` unless already submitted this frame.

import { NovaError } from "./errors";
import { native } from "nova-native";
import type { UiBatch } from "nova-native";
import { input, setUiTextFocus, type InputEvent } from "./input";
import { time } from "./clock";
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, GraphicsPipeline, TextureUsage, createBuffer, createComputePipeline,
    createSampler, createTexture,
} from "./gpu";
import type { Renderer } from "./render";

/**
 * A project-owned UI layer. Creating it attaches it to the renderer, so its current documents are updated and submitted
 * before `renderer.render(...)` by default. A separate project texture in `renderer.ui` takes priority.
 */
export interface UIOptions {
    /** Render target size in pixels; default the renderer's output size. */
    width?: number;
    height?: number;
    /** Density-independent pixel ratio: 1 dp is `scale` pixels. Use 2 or 4 for high-resolution output. Default 1. */
    scale?: number;
    /** Forward engine input as it arrives (default true with renderer, false standalone). Full-client mouse positions map to the UI texture.
     * For scene surfaces or viewports set false and use ui.forwardEvent with texture-local pixels. */
    forwardInput?: boolean;
    /** Default true. Disable to schedule frame(dt) or update/draw and compositing entirely in the project. */
    autoFrame?: boolean;
    /** Reflow before automatic frames when the renderer changes size. Defaults to true if neither pixel dimension was supplied.
     * Set false for project-managed dimensions. Explicit frame/update/draw never resize the document. */
    followRendererSize?: boolean;
}

/** Options of `UI.loadFont`: font family, fallback for missing glyphs, bold and italic. */
export interface FontOptions {
    family: string;
    /** Used for characters the family lacks (for example CJK glyphs). */
    fallback?: boolean;
    bold?: boolean;
    italic?: boolean;
}

/** An event raised by a UI document (click, change, submit, key, focus) for `on(...)` handlers. */
export interface UIEvent {
    type: "click" | "dblclick" | "change" | "submit" | "keydown" | "focus" | "blur";
    /** Id of the element (or of its nearest ancestor with an id). */
    element: string;
    /** change: the new value. */
    value: string;
    document: UIDocument;
}

/**
 * An element of a document, addressed by id.
 *
 * @example
 * const gold = hud.element("gold");   // hud: a UIDocument
 * gold.text = 120;
 * gold.class("low", true).style("color", "#f55");
 */
export class UIElement {
    constructor(readonly document: UIDocument, readonly id: string) {}
    /** The RML content (set it to replace the content; plain text works, `<`, `&` need escaping). */
    get html(): string { return native.uiGetInnerRml(this.document.ui.surface, this.document.id, this.id); }
    set html(rml: string) { native.uiSetInnerRml(this.document.ui.surface, this.document.id, this.id, rml); }
    /** Plain text content (escaped for you).
     *
     * @effect 新文字替换原有内容，尖括号和与号也按原样显示。New text replaces the contents, with angle brackets and ampersands shown literally.
     */
    set text(value: string | number) {
        native.uiSetInnerRml(this.document.ui.surface, this.document.id, this.id, String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    }
    get text(): string { return this.html.replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"); }
    /** Value of an input, select or textarea. */
    get value(): string { return native.uiGetValue(this.document.ui.surface, this.document.id, this.id); }
    set value(v: string) { native.uiSetValue(this.document.ui.surface, this.document.id, this.id, v); }
    /** Sets an inline style (`el.style("width", "300dp")`); an empty value removes it.
     *
     * @effect 缩小进度条填充部分的宽度时，彩色条带会随之缩短。Reducing the width of the fill in a progress bar shortens the colored strip.
     */
    style(name: string, value: string): this { native.uiSetProperty(this.document.ui.surface, this.document.id, this.id, name, value); return this; }
    attr(name: string, value: string): this { native.uiSetAttribute(this.document.ui.surface, this.document.id, this.id, name, value); return this; }
    class(name: string, on = true): this { native.uiSetClass(this.document.ui.surface, this.document.id, this.id, name, on); return this; }
    /** Border box in density-independent pixels; `found` is false when the element does not exist. */
    get box(): { x: number; y: number; width: number; height: number; found: boolean } {
        const b = native.uiBox(this.document.ui.surface, this.document.id, this.id);
        return { x: b.x ?? 0, y: b.y ?? 0, width: b.width ?? 0, height: b.height ?? 0, found: !!b.found };
    }
}

/** A loaded RML document.
 * @example const document: UIDocument = ui.loadFile("ui/input.rml");
 */
export class UIDocument {
    private readonly handlers: Array<{ type: string; element: string | null; callback: (event: UIEvent) => void }> = [];
    constructor(readonly ui: UI, readonly id: number) {}
    element(id: string): UIElement { return new UIElement(this, id); }
    /** Calls `callback` for events of `type` on the element with this id (null: every element of the document). */
    on(type: UIEvent["type"], element: string | null, callback: (event: UIEvent) => void): this {
        this.handlers.push({ type, element, callback });
        return this;
    }
    show(): void { native.uiShowDocument(this.ui.surface, this.id, true); }
    hide(): void { native.uiShowDocument(this.ui.surface, this.id, false); }
    close(): void { native.uiCloseDocument(this.ui.surface, this.id); this.ui["documents"].delete(this.id); }
    /** @internal */
    dispatch(e: UIEvent): void {
        for (const h of this.handlers) if (h.type === e.type && (h.element === null || h.element === e.element)) h.callback(e);
    }
}

const automaticLayers = new WeakSet<Renderer>();
const textSurfaces = new Set<number>();

/** Independent UI surface. RML text layout (字体排版) uses {@link UI.loadFont}. Document ids, layout, input, time and GPU storage belong to the surface.
 * Font registrations are shared until the last surface closes. Dispose each surface when done.
 * @effect 在窗口或独立纹理上排版界面、显示文字和控件。Lay out text and controls in a window or on an independent texture.
 * @example
 * ```ts
 * const screen = new UI(renderer); // one automatic layer per renderer
 * const panel = new UI({ width: 512, height: 256 }); // no renderer or window input required
 * panel.load(markup);
 * panel.frame(dt); // sample panel.texture or pass it to UiComposite; forwardEvent takes local pixels
 * ```
 */
export class UI {
    readonly width: number;
    readonly height: number;
    readonly scale: number;
    /** Borrowed native context handle for low-level ui* calls. UI.dispose() owns its lifetime. */
    readonly surface: number;
    private readonly renderer: Renderer | null;
    private readonly documents = new Map<number, UIDocument>();
    private readonly textures = new Map<number, GpuTexture>();
    private readonly texturePixelCounts = new Map<number, number>();
    private readonly sampler: GpuSampler;
    private pipeline: GraphicsPipeline | null = null;
    private resolve: ComputePipeline | null = null;
    private premult: GpuTexture;
    private layer: GpuTexture;
    private vertexBuffer: GpuBuffer | null = null;
    private indexBuffer: GpuBuffer | null = null;
    private vertexBytes = new Uint8Array(0);
    private indexBytes = new Uint8Array(0);
    private whiteTexture: GpuTexture;
    private unsubscribe: (() => void) | null = null;
    private detachRendererFrame: (() => void) | null = null;
    private lastAppFrame = -1;
    private disposed = false;
    private forward: boolean;
    /** How overlapping document fragments blend, independent of the final scene composite.
     * null follows renderer.uiBlendSpace in SDR, linear light in HDR, encoded when standalone. The shared layer remains
     * straight sRGB bytes. Linear uses an 8-byte/px intermediate instead of 4; a mode switch replaces only that target and its pipeline.
     * For manual composition set e.g. `ui.blendSpace = "linear"` before draw(). */
    blendSpace: "encoded" | "linear" | null = null;
    /** Last submitted document draw, not a presentation receipt. Space is null before the first draw. */
    lastFrame = { vertices: 0, indices: 0, batches: 0, blendSpace: null as UI["blendSpace"] };

    constructor(renderer: Renderer, options?: UIOptions);
    constructor(options: Pick<UIOptions, "scale" | "forwardInput"> & { width: number; height: number });
    constructor(target: Renderer | UIOptions, options?: UIOptions) {
        const renderer = this.renderer = "attachUiFrame" in target ? target : null;
        if (!renderer && options) throw new NovaError("NV-UI-0001", "Pass one options object for a standalone UI");
        const config: UIOptions = "attachUiFrame" in target ? options ?? {} : target;
        const automatic = config.autoFrame ?? !!renderer;
        if (!renderer && (automatic || config.followRendererSize)) throw new NovaError("NV-UI-0001", "Automatic UI needs a renderer");
        if (renderer && automatic && automaticLayers.has(renderer)) {
            throw new NovaError("NV-UI-0001", "Renderer already has an automatic UI. Load another document, or use new UI({width, height}) for a separate surface.");
        }
        this.width = config.width ?? renderer?.width ?? 0;
        this.height = config.height ?? renderer?.height ?? 0;
        this.scale = config.scale ?? 1;
        this.forward = config.forwardInput ?? !!renderer;
        if (!Number.isInteger(this.width) || !Number.isInteger(this.height) || this.width < 1 || this.height < 1 ||
            this.width > 16384 || this.height > 16384 || !Number.isFinite(this.scale) || this.scale <= 0) {
            throw new NovaError("NV-UI-0001", "UI needs integer width and height in 1..16384 pixels and positive finite scale");
        }
        this.surface = native.uiInit({ width: this.width, height: this.height, dpRatio: this.scale });
        const allocated: (GpuTexture | GpuSampler)[] = [];
        try {
            this.sampler = createSampler({ filter: "linear", address: "clamp", name: "ui sampler" });
            allocated.push(this.sampler);
            [this.premult, this.layer] = this.createLayers(this.width, this.height);
            allocated.push(this.premult, this.layer);
            this.whiteTexture = createTexture({ width: 1, height: 1, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst, name: "ui white" });
            allocated.push(this.whiteTexture);
            this.whiteTexture.write(new Uint8Array([255, 255, 255, 255]));
        } catch (error) {
            for (const resource of allocated) resource.dispose();
            native.uiDispose(this.surface);
            throw error;
        }
        if (automatic && renderer) automaticLayers.add(renderer);
        const follow = config.followRendererSize ?? (config.width === undefined && config.height === undefined);
        if (this.forward) this.unsubscribe = input.onEvent(e => {
            if (automatic && renderer?.ui && renderer.ui !== this.layer) return;
            if (automatic && follow && renderer && (renderer.width !== this.width || renderer.height !== this.height)) {
                this.resize(renderer.width, renderer.height);
                // Reflow hit testing before the first input at the new size. Leave event dispatch to update().
                native.uiUpdate(this.surface, 0);
            }
            this.forwardEvent(e);
        });
        if (automatic && renderer) this.detachRendererFrame = renderer.attachUiFrame(() => {
            if (renderer.ui && renderer.ui !== this.layer) return;
            if (follow && (renderer.width !== this.width || renderer.height !== this.height)) {
                this.resize(renderer.width, renderer.height);
                if (this.lastAppFrame === time.frame) {
                    // Repaint new targets without advancing animations or delivering input twice.
                    this.draw();
                    renderer.ui = this.layer;
                    return;
                }
            }
            if (this.lastAppFrame !== time.frame) this.frame(time.delta);
        });
    }

    /** Straight-alpha sRGB bytes for renderer.ui. For a scene material use Texture.fromGpu(ui.texture, "srgb");
     * replace the map after resizing. Standalone layers always expose the additional sRGB view. */
    get texture(): GpuTexture { return this.layer; }

    /** Total number of texels of the glyph atlases and images the UI holds (grows with the scale: glyphs are re-rasterized). */
    get texturePixels(): number {
        let n = 0;
        for (const v of this.texturePixelCounts.values()) n += v;
        return n;
    }

    /** Loads a font for UI text (中文文字、字体回退). See {@link FontOptions.fallback}. `path` is a project file, or `system:<file>` for a file of the Windows font folder.
     *
     * @effect 主字体缺少某个汉字时，含有该字的备用字体能让它正常显示。If the main font lacks a Chinese character, a fallback font containing it can display it instead.
     */
    loadFont(path: string, options: FontOptions): void {
        native.uiLoadFont(this.surface, path, options.family, options.fallback ?? false, options.bold ?? false, options.italic ?? false);
    }
    /** Loads and shows RML without a browser stylesheet. Set display:block for a sized div; inline elements may have zero width.
     * Inspect document.element(id).box after layout and lastFrame after drawing. */
    load(rml: string): UIDocument {
        return this.register(native.uiLoadDocument(this.surface, rml, false));
    }
    /** Loads a document from a project file. */
    loadFile(path: string): UIDocument {
        return this.register(native.uiLoadDocument(this.surface, path, true));
    }
    private register(id: number): UIDocument {
        const doc = new UIDocument(this, id);
        this.documents.set(id, doc);
        return doc;
    }

    private get linearLight(): boolean {
        const space = this.blendSpace === null ? (this.renderer?.hdrOutput ? "linear" : this.renderer?.uiBlendSpace ?? "encoded") : this.blendSpace;
        if (space !== "linear" && space !== "encoded") throw new NovaError("NV-UI-0001", "UI blend space must be linear or encoded");
        return space === "linear";
    }

    private intermediate(width: number, height: number, linear: boolean): GpuTexture {
        return createTexture({ width, height, format: linear ? "rgba16float" : "rgba8unorm",
            usage: TextureUsage.RenderTarget | TextureUsage.Sampled, name: "ui premultiplied" });
    }

    private createLayers(width: number, height: number): [GpuTexture, GpuTexture] {
        const premult = this.intermediate(width, height, this.linearLight);
        try {
            const layer = createTexture({ width, height, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.Sampled, srgbView: true, name: "ui layer" });
            return [premult, layer];
        } catch (error) {
            premult.dispose();
            throw error;
        }
    }

    /**
     * Resize output in pixels and optionally change pixels per dp. Keeps documents and handlers; `texture` changes on resize.
     * For manual sizing set followRendererSize: false and call before ui.frame() and rendering. Example: `ui.resize(renderer.width, renderer.height, 1.5)`.
     */
    resize(width: number, height: number, scale = this.scale): void {
        if (this.disposed || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
            width > 16384 || height > 16384 || !Number.isFinite(scale) || scale <= 0) {
            throw new NovaError("NV-UI-0001", "UI.resize needs a live UI, valid pixel dimensions and positive scale");
        }
        const changed = width !== this.width || height !== this.height;
        if (!changed && scale === this.scale) return;
        const next = changed ? this.createLayers(width, height) : null;
        try {
            native.uiResize(this.surface, { width, height, dpRatio: scale });
        } catch (error) {
            next?.forEach(t => t.dispose());
            throw error;
        }
        if (next) {
            if (this.renderer?.ui === this.layer) this.renderer.ui = null;
            if (this.premult.format !== next[0].format) {
                this.pipeline?.dispose();
                this.pipeline = null;
            }
            this.premult.dispose();
            this.layer.dispose();
            [this.premult, this.layer] = next;
        }
        Object.assign(this, { width, height, scale });
    }

    /** Scale the interface (界面缩放、放大文字) in pixels per dp. Recompute layout and rasterize glyphs at the new scale.
     *
     * @effect 调高比例后，以 dp 设定的文字和控件变大，界面按新尺寸重新排版。Increasing the scale enlarges text and controls sized in dp and reflows the interface.
     */
    setScale(scale: number): void {
        this.resize(this.width, this.height, scale);
    }

    /**
     * True while a text field (`<input type="text|password|number">`, `<textarea>`) has the focus. The window then delivers typed text to it automatically;
     * a game should ignore letter keys (WASD, shortcuts) while this is true, because the key events arrive as well.
     */
    get wantsTextInput(): boolean { return native.uiWantsText(this.surface); }

    /** True while the mouse is over an element of the UI: the game should not also react to the click. */
    get hovering(): boolean { return native.uiHovering(this.surface); }

    /** Send one event to this UI only. Use texture pixels from the top left (not dp), or include clientWidth/clientHeight
     * to map the full source client to this texture. To keep the cursor, omit both coordinates and client dimensions.
     *
     * @effect 转发点击并附上窗口尺寸时，即使界面分辨率不同，点击也会落在对应位置。A forwarded click with window dimensions lands at the matching spot even when the interface uses a different resolution.
     * @example ui.forwardEvent({type:"mouse_move", x:u * ui.width, y:v * ui.height});
     */
    forwardEvent(e: InputEvent): void {
        if (this.disposed) throw new NovaError("NV-UI-0001", "Cannot send input to a disposed UI");
        if (e.type === "mouse_move" || e.type === "mouse_button") {
            const w = e.clientWidth ?? this.width, h = e.clientHeight ?? this.height;
            if ((e.clientWidth === undefined) !== (e.clientHeight === undefined) || !Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0) {
                throw new NovaError("NV-UI-0001", "Expected positive integer clientWidth and clientHeight together");
            }
            if (e.type === "mouse_move" || e.x !== undefined || e.y !== undefined || e.clientWidth !== undefined) {
                if (e.x === undefined || e.y === undefined || !Number.isFinite(e.x) || !Number.isFinite(e.y)) {
                    throw new NovaError("NV-UI-0001", "Expected finite x and y together, or neither on a button");
                }
                native.uiMouseMove(this.surface, Math.floor(e.x * this.width / w), Math.floor(e.y * this.height / h));
            }
        }
        switch (e.type) {
            case "mouse_button":
                native.uiMouseButton(this.surface, e.button === 3 ? 1 : e.button === 2 ? 2 : e.button - 1, e.down);
                break;
            case "wheel": native.uiMouseWheel(this.surface, -e.y); break;
            case "key": native.uiKey(this.surface, e.key, e.down); break;
            case "text": native.uiText(this.surface, e.text); break;
        }
    }

    /** Advances, draws and, when attached, explicitly sets renderer.ui to this texture. Suppresses autoFrame for this engine frame. */
    frame(dt: number): void {
        this.lastAppFrame = time.frame;
        this.update(dt);
        if (this.disposed) return; // An event handler may close its own surface.
        this.draw();
        if (this.renderer) this.renderer.ui = this.layer;
    }

    /** Advances animations and layout, and delivers the events of the elements. */
    update(dt: number): void {
        native.uiUpdate(this.surface, dt);
        for (const e of native.uiPollEvents(this.surface)) {
            const doc = this.documents.get(e.document ?? 0);
            if (!doc) continue;
            doc.dispatch({ type: e.type as UIEvent["type"], element: e.element ?? "", value: e.value ?? "", document: doc });
        }
        if (this.forward && !this.disposed) {
            if (this.wantsTextInput) textSurfaces.add(this.surface);
            else textSurfaces.delete(this.surface);
            setUiTextFocus(textSurfaces.size > 0);
        }
    }

    private uploadTextures(): void {
        for (const id of native.uiReleasedTextures(this.surface)) {
            this.textures.get(id)?.dispose();
            this.textures.delete(id);
            this.texturePixelCounts.delete(id);
        }
        for (const t of native.uiNewTextures(this.surface)) {
            const w = t.width!, h = t.height!;
            const bytes = new Uint8Array(w * h * 4);
            if (native.uiReadTexture(this.surface, t.id!, bytes) !== bytes.length) {
                throw new NovaError("NV-UI-0001", `Incomplete UI image or font atlas ${t.id} (${w}x${h})`);
            }
            const tex = createTexture({ width: w, height: h, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst, name: `ui texture ${t.id}` });
            tex.write(bytes);
            this.textures.set(t.id!, tex);
            this.texturePixelCounts.set(t.id!, w * h);
        }
    }

    /** Draws the documents into the UI layer (called by `frame`). */
    draw(): void {
        if (this.disposed) throw new NovaError("NV-UI-0001", "Cannot draw a disposed UI");
        const linearLight = this.linearLight ? 1 : 0;
        if ((this.premult.format === "rgba16float") !== !!linearLight) {
            const next = this.intermediate(this.width, this.height, !!linearLight);
            this.premult.dispose();
            this.premult = next;
            this.pipeline?.dispose();
            this.pipeline = null;
        }
        const frame = native.uiRender(this.surface);
        this.uploadTextures();
        const vertexCount = frame.vertexCount ?? 0, indexCount = frame.indexCount ?? 0;
        const batches = (frame.batches ?? []) as UiBatch[];
        this.pipeline ??= new GraphicsPipeline({ file: "nova/ui.slang", vertexEntry: "vsMain", pixelEntry: "psMain", colorFormats: [this.premult.format], blend: "alpha", cull: "none", name: "nova ui" });
        this.resolve ??= createComputePipeline({ file: "nova/uiresolve.slang", entry: "main", name: "nova ui resolve" });
        if (vertexCount === 0) {
            this.premult.clear([0, 0, 0, 0]);
        } else {
            if (this.vertexBytes.length < vertexCount * 24) this.vertexBytes = new Uint8Array(Math.max(vertexCount * 24, this.vertexBytes.length * 2));
            if (this.indexBytes.length < indexCount * 4) this.indexBytes = new Uint8Array(Math.max(indexCount * 4, this.indexBytes.length * 2));
            native.uiReadVertices(this.surface, this.vertexBytes);
            native.uiReadIndices(this.surface, this.indexBytes);
            if (!this.vertexBuffer || this.vertexBuffer.size < this.vertexBytes.length) {
                this.vertexBuffer?.dispose();
                this.vertexBuffer = createBuffer({ size: this.vertexBytes.length, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "ui vertices" });
            }
            if (!this.indexBuffer || this.indexBuffer.size < this.indexBytes.length) {
                this.indexBuffer?.dispose();
                this.indexBuffer = createBuffer({ size: this.indexBytes.length, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "ui indices" });
            }
            this.vertexBuffer.write(this.vertexBytes.subarray(0, vertexCount * 24));
            this.indexBuffer.write(this.indexBytes.subarray(0, indexCount * 4));
            let first = true;
            for (const b of batches) {
                const tex = b.texture ? this.textures.get(b.texture) : undefined;
                if (b.texture && !tex) throw new NovaError("NV-UI-0001", `Missing UI image or font atlas ${b.texture} for surface ${this.surface}`);
                this.pipeline.draw({
                    vertices: this.vertexBuffer, indices: this.indexBuffer, tex: tex ?? this.whiteTexture, samp: this.sampler,
                    indexStart: b.indexStart ?? 0, textured: tex ? 1 : 0, hasScissor: b.scissor ? 1 : 0, linearLight,
                    viewport: [this.width, this.height], pad2: [0, 0], scissor: [b.x ?? 0, b.y ?? 0, b.width ?? 0, b.height ?? 0],
                }, { targets: [this.premult], vertexCount: b.indexCount ?? 0, ...(first ? { clearColor: [0, 0, 0, 0] as const } : {}) });
                first = false;
            }
        }
        this.resolve.dispatchThreads({ source: this.premult, output: this.layer.uav, size: [this.width, this.height], linearLight }, [this.width, this.height]);
        this.lastFrame = { vertices: vertexCount, indices: indexCount, batches: batches.length, blendSpace: linearLight ? "linear" : "encoded" };
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.renderer?.ui === this.layer) this.renderer.ui = null;
        this.unsubscribe?.();
        if (this.detachRendererFrame && this.renderer) automaticLayers.delete(this.renderer);
        this.detachRendererFrame?.();
        this.detachRendererFrame = null;
        if (textSurfaces.delete(this.surface)) setUiTextFocus(textSurfaces.size > 0);
        this.documents.clear();
        native.uiDispose(this.surface);
        for (const t of this.textures.values()) t.dispose();
        this.textures.clear();
        this.texturePixelCounts.clear();
        this.vertexBuffer?.dispose();
        this.indexBuffer?.dispose();
        this.premult.dispose();
        this.layer.dispose();
        this.whiteTexture.dispose();
        this.sampler.dispose();
        this.pipeline?.dispose();
        this.resolve?.dispose();
    }
}
