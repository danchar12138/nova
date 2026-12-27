import { renderConfig } from "../app";
import { display } from "../display";
import { NovaError } from "../errors";
import { AreaDownsample, createComputePipeline, createSampler, createTexture, present, TextureUsage,
    type ComputePipeline, type GpuTexture, type GpuTextureFormat, type GpuSampler } from "../gpu";
import { checkShifts, SpatialResolve, type ProjectionShifts } from "./spatial";
import { TemporalResolve, type TemporalInputs } from "./temporal";

function fail(message: string): never { throw new NovaError("NV-RENDER-0001", `RenderSurface: ${message}`); }

/** Per-view resources for custom draws, compute or external passes. No scene or Renderer required.
 * @effect 自绘跟随窗口像素，按需复用空间抗锯齿、时域重建与等比呈现。Resize targets and resolve a custom view before UI.
 * Use stable nointerpolation IDs for procedural seeds. In Slang import nova.footprint for cellSeed,
 * periodicCoverage(phase,lo,hi,fwidth(phase)) and edgeCoverage(signedDistance,width). For varying cells sum intervalCoverage weighted by each value.
 * For varying normals use filteredRoughness, for cross-view coverage use keepCoverage(seed,weight).
 * Share {@link fitShadowCascades} across draw paths. For linear scattering see {@link FogPasses} or
 * import nova.mediumintegral for heightFogSegment, mediumSegment and composeMedium(segment,float4(rgb,0)).
 * @example
 * const view = new RenderSurface();
 * onFrame(() => {
 *     const hdr = view.sample(SpatialResolve.rotated4(), (color, shift) => drawScene(color, shift));
 *     const output = view.target("output", "rgba8unorm");
 *     toneMap(hdr, output); view.present(output);
 * });
 */
export class RenderSurface {
    private readonly targets = new Map<string, GpuTexture>();
    private readonly sum = new SpatialResolve();
    private temporal?: TemporalResolve;
    private previous?: GpuTexture;
    private previousInput?: { width:number; height:number; integrated:boolean };
    private area?: AreaDownsample;
    private fit?: ComputePipeline;
    private sampler?: GpuSampler;
    private sampling = false;

    private allocate(key: string, format: GpuTextureFormat, width: number, height: number, usage: number): GpuTexture {
        if (![width,height].every(v => Number.isInteger(v) && v > 0 && v <= 16384)) fail("expected integer size 1..16384");
        const old = this.targets.get(key);
        if (old && !old.disposed && old.width === width && old.height === height && old.format === format && old.usage === usage) return old;
        const t = createTexture({ width, height, usage, format, name: `surface ${key}` });
        if (old && !old.disposed) old.dispose();
        this.targets.set(key,t);
        return t;
    }

    /** Borrow by stable name each frame. Defaults to current display pixels and sampled + storage + color target.
     * Supply exact dimensions for fixed grids, independent scale or secondary views. Depth needs explicit usage.
     * Changing a descriptor replaces that slot. Recompute projection and dispatch sizes from the returned texture. */
    target(name: string, format: GpuTextureFormat = "rgba16float", width = display.width, height = display.height,
           usage: number = TextureUsage.Sampled | TextureUsage.Storage | TextureUsage.RenderTarget): GpuTexture {
        if (!name) fail("expected a nonempty target name");
        return this.allocate("user/" + name, format, width, height, usage);
    }

    /** Draw linear RGBA once per projection. Add clipOffset * clip.w to clip.xy in every relevant vertex path.
     * Run simulation, lighting updates and UI once outside draw. One sample skips accumulation. Returns a borrowed
     * RGBA16F view until the next sample. For project-owned textures see {@link SpatialResolve}. */
    sample(shifts: ProjectionShifts, draw: (color: GpuTexture, clipOffset: [number, number], index: number) => void,
           width = display.width, height = display.height): GpuTexture {
        checkShifts(shifts, false);
        if (this.sampling) fail("nested draws need a separate view");
        const t = this.allocate("linear", "rgba16float", width, height, TextureUsage.Sampled | TextureUsage.Storage | TextureUsage.RenderTarget | TextureUsage.CopySrc);
        if (renderConfig.packageRecording) this.sum.prepareSum();
        this.sampling = true;
        this.sum.reset();
        try {
            shifts.forEach(([x,y], i) => {
                const result: unknown = draw(t, [2*x/width, -2*y/height], i);
                if (result instanceof Promise) fail("draw must record synchronously");
                if (shifts.length > 1) this.sum.add(t);
            });
            if (shifts.length > 1) this.sum.resolve(t);
            return t;
        } finally { this.sampling = false; }
    }

    /** Borrow alternating reversed depth attachments before drawing, then pass the result to reproject.
     * For point samples, history uses the prior attachment and jitter without a copy. A custom pair can
     * instead supply depthHistory directly. Cuts or projection depth-range changes need resetHistory(). */
    depthTarget(width = display.width, height = display.height): GpuTexture {
        const key = this.lastDepth && this.lastDepth.depth === this.targets.get("depth0") ? "depth1" : "depth0";
        return this.allocate(key,"depth32float",width,height,TextureUsage.DepthStencil | TextureUsage.Sampled);
    }
    private lastDepth?: TemporalInputs["depthHistory"];

    /** Resolve linear RGBA16F using {@link TemporalResolve}. Supply actual jitter in pixels (or integrated),
     * reversed depth and previous-minus-current unjittered UV motion. History rotates on success only.
     * Call resetHistory on cuts or skipped views. Resize of the output starts a new history automatically.
     * The returned texture is the next history. Read only, before color grading and UI. */
    reproject(input: Omit<TemporalInputs, "history" | "output"> & Required<Pick<TemporalInputs, "motion" | "depth">>,
              width = display.width, height = display.height): GpuTexture {
        if (!input.depth || !input.motion) fail("reprojection requires reversed depth and UV motion, use sample for spatial AA");
        const old = this.previousInput, integrated = input.jitter === "integrated";
        const history = this.previous?.width === width && this.previous.height === height &&
            old?.width === input.current.width && old.height === input.current.height && old.integrated === integrated ? this.previous : undefined;
        const own = input.depth === this.targets.get("depth0") || input.depth === this.targets.get("depth1");
        const depthHistory = history ? input.depthHistory ?? (own ? this.lastDepth : undefined) : undefined;
        const output = this.allocate(this.previous && this.previous === this.targets.get("a") ? "b" : "a", "rgba16float", width, height,
                                     TextureUsage.Storage | TextureUsage.Sampled | TextureUsage.CopySrc);
        this.temporal ??= new TemporalResolve();
        this.temporal.dispatch({ ...input, history, depthHistory, output });
        this.previousInput = { width: input.current.width, height: input.current.height, integrated };
        this.lastDepth = own && input.jitter !== "integrated" ? { depth:input.depth, jitter:[...input.jitter] } : undefined;
        this.previous = output;
        return output;
    }

    /** Invalidate the temporal reference without reallocating. */
    resetHistory(): void { this.previous = this.previousInput = this.lastDepth = undefined; }

    /** Fit opaque sRGB RGBA8 into display pixels, center with black margins. Linear-light area reduction up to 16x,
     * bilinear enlargement. Integer mode uses exact nearest replication and rejects undersized displays.
     * Returns actual [left,top,width,height] for pointer mapping. Use present(texture) directly for stretch or HDR. */
    present(source: GpuTexture, mode: "fit" | "integer" = "fit"): [number, number, number, number] {
        if (mode !== "fit" && mode !== "integer") fail("expected fit or integer");
        if (source.disposed || source.format !== "rgba8unorm" || source.depth !== 1 || source.arrayLayers !== 1 ||
            !(source.usage & TextureUsage.Sampled)) fail("present needs a live sampled 2D rgba8unorm");
        const { width, height } = display;
        const scale = Math.min(width/source.width, height/source.height);
        const factor = mode === "integer" ? Math.floor(scale) : scale;
        if (!factor) fail("integer scale cannot fit, choose fit or a smaller source");
        const w = Math.max(1, Math.round(source.width * factor)), h = Math.max(1, Math.round(source.height * factor));
        const x = Math.floor((width-w)/2), y = Math.floor((height-h)/2);
        const usage = TextureUsage.Sampled | TextureUsage.Storage;
        let image = source;
        // The recording viewport cannot predict the desktop or a later window resize.
        if (renderConfig.packageRecording) {
            this.area ??= new AreaDownsample();
            this.fit ??= createComputePipeline({file:"nova/fit.slang"});
        }
        if (w < source.width || h < source.height) {
            this.area ??= new AreaDownsample();
            image = this.allocate("reduced", "rgba8unorm", w, h, usage);
            this.area.dispatch(source, image, {colorSpace:"srgb"});
        }
        if (w === width && h === height && (mode === "fit" || factor === 1)) present(image);
        else {
            this.fit ??= createComputePipeline({file:"nova/fit.slang"});
            this.sampler ??= createSampler({filter:"linear", address:"clamp"});
            const target = this.allocate("fitted", "rgba8unorm", width, height, usage);
            this.fit.dispatchThreads({ image, output:target.uav, samplerState:this.sampler, extent:[width,height],
                origin:[x,y], size:[w,h], multiple:mode === "integer" ? factor : 0 }, [width,height]);
            present(target);
        }
        return [x,y,w,h];
    }

    /** Release only the view's textures and passes. */
    dispose(): void {
        if (this.sampling) fail("cannot dispose during sample");
        for (const t of this.targets.values()) if (!t.disposed) t.dispose();
        this.targets.clear(); this.resetHistory(); this.sum.dispose();
        this.area?.dispose(); this.area = undefined; this.temporal?.dispose(); this.temporal = undefined;
        this.fit?.dispose(); this.fit = undefined; this.sampler?.dispose(); this.sampler = undefined;
    }
}
