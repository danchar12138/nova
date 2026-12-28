import { NovaError } from "../errors";
import { BufferUsage, type ComputePipeline, GpuBuffer, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createTexture } from "../gpu";
import { checkExposureState } from "./exposure";
import { FRAME_DATA_FLOATS } from "./gpuscene";
import { checkShifts, type ProjectionShifts } from "./spatial";

const MAX_LEVELS = 8;
// The header is refreshed for every projection. The capture pass owns the following float32.
const HEADER_WORDS = MAX_LEVELS + 9;

function checkTexture(t: GpuTexture, depth: boolean): void {
    const formats = depth ? ["r32float", "depth32float"] : ["rgba16float"];
    if (!(t instanceof GpuTexture) || t.disposed || t.depth !== 1 || t.arrayLayers !== 1 ||
        !(t.usage & TextureUsage.Sampled) || !formats.includes(t.format))
        throw new NovaError("NV-RENDER-0001", `ScreenSpaceReflections needs live sampled 2D ${formats.join(" or ")}`);
}

/** Input metadata for {@link ScreenSpaceReflections.capture}. */
export interface ReflectionCapture {
    /** Matching reverse Z, sampled 2D r32float or depth32float. Omit to skip occlusion rejection. */
    depth?: GpuTexture;
    /** Projection shifts in render pixels. Color uses their mean, depth belongs to the last. Default [0,0]. */
    shifts?: ProjectionShifts;
    /** Linear multiplier already applied to RGB. Default 1. Zero invalidates radiance. For built-in metering,
     * supply nova.common FrameData and {@link HistogramExposure} state before updating the meter. */
    exposure?: number | { frame: GpuBuffer; state: GpuBuffer };
}

/** Hierarchical screen space reflections (屏幕空间反射). Independent of {@link Renderer.ssr}.
 * Use one per view. Input textures are borrowed. Tracing uses up to seven progressively halved
 * r32float levels. Capturing adds 8 bytes/pixel including optional depth. A size change discards the capture.
 * Slang: import nova.ssr. Bind the build result as ByteAddressBuffer. traceSsrHit takes a unit ray
 * and perspective FrameData, returns pixel coordinates, reverse depth and weight (0 on miss).
 * Use sampleSsr with unjittered clip position in the captured view and reverse depth gradient per pixel, or
 * sample your own image at the hit. See shaders/nova/ssr.slang and nova/resolve.slang.
 * @effect 用画面中可见的物体计算光滑表面的倒影，屏幕外信息不可用。Reflect visible objects on glossy surfaces using only screen data.
 * @example
 * const ssr = new ScreenSpaceReflections();
 * ssr.capture(litColor, { depth }); // before build to reflect this frame
 * const table = ssr.build(depth);
 * pass.dispatchThreads({ table, output: target.uav }, [depth.width, depth.height]);
 * ssr.dispose();
 */
export class ScreenSpaceReflections {
    /** Renderer scheduling switch when ray tracing is off. Manual builds always run. */
    enabled = true;
    /** Built-in raster source (同帧反射、反射滞后). 'previous' reprojects the preceding combined frame, including forward draws.
     * 'current' adds one opaque shading pass per resolve, before forward draws and sample effects. No recursive
     * reflection. Full spatial sampling uses each projection, shared shading uses the last projection at edges.
     * Hybrid requires 'previous' when screen reflections are active. Manual passes choose their own capture order.
     * See {@link GraphicsSnapshot.ssrSource} and {@link GraphicsSnapshot.ssrSourcePasses}.
     * @example renderer.ssr.source = "current";
     */
    source: "previous" | "current" = "previous";
    /** Ray length in meters. */
    maxDistance = 60;
    /** GGX strata per rough surface. One samples the centre, 2..4 spread across the lobe.
     * Smooth mirrors always trace once. Cost scales with rays and maxSteps.
     * @example renderer.ssr.samples = 2;
     */
    samples = 4;
    /** Steps of the hierarchical march per ray (8 to 128). */
    maxSteps = 48;

    private levels: GpuTexture[] = [];
    private color: GpuTexture | null = null;
    private table: GpuBuffer | null = null;
    private hiz: ComputePipeline | null = null;
    private copy: ComputePipeline | null = null;
    private touch: ComputePipeline | null = null;
    private key = "";
    private haveColor = false;
    private levelCount = 0;
    private bound = false;
    private built = false;
    private readonly shifts = new Float32Array(4);
    /** Whether the most recent build bound a capture. Zero exposure still yields zero confidence. */
    get historyBound(): boolean { return this.bound; }

    /** Discard previous reflections on cuts or gaps without reallocating the pyramid. */
    reset(): void { this.haveColor = false; }

    /** Shader resource index of the table the resolve pass reads, 0xffffffff when no pyramid has been built. */
    get tableIndex(): number {
        return this.table && this.built ? this.table.srvIndex : 0xffffffff;
    }

    /** @internal Reserve the descriptor before EnvData is published, including the first projection. */
    reserve(): number {
        this.table ??= createBuffer({ size: (HEADER_WORDS + 1) * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova ssr table" });
        return this.table.srvIndex;
    }

    /** @internal Check requests before modifying any view history. */
    validate(): void {
        if (!Number.isInteger(this.samples) || this.samples < 1 || this.samples > 4)
            throw new NovaError("NV-RENDER-0001", "ScreenSpaceReflections.samples requires an integer in 1..4");
        if (typeof this.enabled !== "boolean" || (this.source !== "current" && this.source !== "previous"))
            throw new NovaError("NV-RENDER-0001", "render.ssr needs boolean enabled and source current or previous");
        if (typeof this.maxDistance !== "number" || !Number.isFinite(Math.fround(this.maxDistance)) || !(Math.fround(this.maxDistance) > 0) ||
            !Number.isInteger(this.maxSteps) || this.maxSteps < 8 || this.maxSteps > 128)
            throw new NovaError("NV-RENDER-0001", "ScreenSpaceReflections needs positive float32 maxDistance and integer maxSteps in 8..128");
    }

    private ensure(width: number, height: number): void {
        const key = `${width}x${height}`;
        if (key === this.key) return;
        this.release();
        this.levelCount = Math.max(1, Math.min(MAX_LEVELS, Math.floor(Math.log2(Math.min(width, height))) - 2));
        for (let i = 1; i < this.levelCount; i++) {
            this.levels.push(createTexture({
                width: Math.max(1, (width + (1 << i) - 1) >> i), height: Math.max(1, (height + (1 << i) - 1) >> i), format: "r32float",
                usage: TextureUsage.Storage | TextureUsage.Sampled, name: `nova hiz ${i}`,
            }));
        }
        this.reserve();
        this.key = key;
    }

    /** Build from sampled 2D reverse Z (r32float or depth32float). The returned raw table borrows depth.
     * Bind before the next build, capture or dispose. {@link ScreenSpaceReflections.capture} is optional
     * for tracing. Without a capture sampleSsr returns zero confidence. */
    build(depth: GpuTexture): GpuBuffer {
        checkTexture(depth, true);
        this.validate();
        this.ensure(depth.width, depth.height);
        this.hiz ??= createComputePipeline({ file: "nova/hiz.slang", entry: "main", name: "nova hiz" });
        this.touch ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
        let src: GpuTexture = depth;
        for (const level of this.levels) {
            this.hiz.dispatchThreads({ source: src, output: level.uav, srcSize: [src.width, src.height], size: [level.width, level.height] }, [level.width, level.height]);
            src = level;
        }
        const table = new Uint32Array(HEADER_WORDS).fill(0xffffffff);
        table[0] = depth.srvIndex;
        this.levels.forEach((l, i) => { table[i + 1] = l.srvIndex; });
        table[MAX_LEVELS] = this.levelCount;
        this.bound = this.haveColor;
        table[MAX_LEVELS + 1] = this.haveColor ? this.color!.srvIndex : 0xffffffff;
        table[MAX_LEVELS + 2] = this.maxSteps;
        const params = new Float32Array(table.buffer);
        params[MAX_LEVELS + 3] = this.maxDistance;
        params.set(this.shifts, MAX_LEVELS + 4);
        table[MAX_LEVELS + 8] = this.samples;
        this.table!.write(table);
        this.table!.sampledTextures = this.haveColor ? [depth, ...this.levels, this.color!] : [depth, ...this.levels];
        // The built-in resolve reads the table indirectly through EnvData.
        this.touch.dispatch({ buffer: this.table }, [1]);
        this.built = true;
        return this.table!;
    }

    /** Copy sampled 2D rgba16float linear RGB for the next build. Supply {@link ReflectionCapture.depth}
     * to reject taps differing by over 0.2% in reverse Z. Coplanar replacements and blended layers
     * cannot be distinguished by depth alone. Use before build for same-frame input, after drawing
     * for previous-frame input. The source alpha is ignored. */
    capture(scene: GpuTexture, options: ReflectionCapture = {}): void {
        checkTexture(scene, false);
        if (!options || typeof options !== "object" || Array.isArray(options) ||
            Object.keys(options).some(k => k !== "depth" && k !== "shifts" && k !== "exposure"))
            throw new NovaError("NV-RENDER-0001", "ScreenSpaceReflections.capture expects { depth?, shifts?, exposure? }");
        const { depth, shifts, exposure = 1 } = options;
        if (depth !== undefined) {
            checkTexture(depth, true);
            if (scene.width !== depth.width || scene.height !== depth.height)
                throw new NovaError("NV-RENDER-0001", "ScreenSpaceReflections capture needs matching color and depth dimensions");
        }
        if (shifts !== undefined) checkShifts(shifts, false);
        if (typeof exposure === "number") {
            if (!Number.isFinite(Math.fround(exposure)) || exposure < 0 || (exposure > 0 && !Math.fround(exposure)))
                throw new NovaError("NV-RENDER-0001", "ScreenSpaceReflections exposure needs a nonnegative float32 multiplier");
        } else {
            if (!(exposure?.frame instanceof GpuBuffer) || exposure.frame.disposed || exposure.frame.stride !== FRAME_DATA_FLOATS * 4 ||
                exposure.frame.size < exposure.frame.stride || !(exposure.frame.usage & BufferUsage.Storage))
                throw new NovaError("NV-RENDER-0001", "ScreenSpaceReflections exposure.frame needs live nova.common FrameData");
            checkExposureState(exposure.state);
        }
        this.ensure(scene.width, scene.height);
        this.color ??= createTexture({ width: scene.width, height: scene.height, format: "rgba16float",
            usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova ssr captured color" });
        this.copy ??= createComputePipeline({ file: "nova/ssr_capture.slang", entry: "main", name: "nova ssr copy" });
        const size = [scene.width, scene.height] as const;
        this.copy.dispatchThreads({ source: scene, output: this.color!.uav, size,
            withDepth: depth ? 1 : 0, ...(depth ? { depth } : {}),
            metadata: this.table!.uav, exposureOffset: HEADER_WORDS * 4,
            ...(typeof exposure === "number" ? { exposure } : { exposure: -1, frame: exposure.frame, exposureState: exposure.state }),
        }, size);
        this.shifts.fill(0);
        if (shifts) {
            let x = 0, y = 0;
            for (const shift of shifts) { x += shift[0]; y += shift[1]; }
            this.shifts.set([x / shifts.length, y / shifts.length, ...shifts[shifts.length-1]!]);
        }
        this.haveColor = true;
    }

    private release(): void {
        for (const l of this.levels) l.dispose();
        this.levels = [];
        if (this.table) this.table.sampledTextures = [];
        this.color?.dispose();
        this.color = null;
        this.haveColor = this.bound = this.built = false;
        this.key = "";
        this.levelCount = 0;
    }

    dispose(): void {
        this.release();
        this.hiz?.dispose(); this.copy?.dispose(); this.touch?.dispose();
        this.hiz = this.copy = this.touch = null;
        this.table?.dispose();
        this.table = null;
    }
}
