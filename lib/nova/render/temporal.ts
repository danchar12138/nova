import { createComputePipeline, createSampler, TextureUsage, type GpuTexture } from "../gpu";
import { NovaError } from "../errors";

/** Halton low-discrepancy sequence value of `index` in `base`. */
function halton(index: number, base: number): number {
    let f = 1, r = 0;
    while (index > 0) { f /= base; r += f * (index % base); index = Math.floor(index / base); }
    return r;
}

/** Caller-owned 2D inputs for {@link TemporalResolve.dispatch}. Coordinates start at the top left. */
export interface TemporalInputs {
    /** Sampled opaque linear RGB in rgba16float. Use one exposure for current and history. */
    current: GpuTexture;
    /** Sampled reversed depth at current size, depth32float or r32float. Higher is nearer, zero is sky. */
    depth: GpuTexture;
    /** Sampled rg16float or rg32float at current size. Unjittered previous UV = current UV + motion. */
    motion: GpuTexture;
    /** Projection shift in current pixels (+right,+down), each in [-0.5,0.5]. A texel samples its center minus this shift.
     * Use "integrated" for a pixel average (已合成的空间采样). Preserves current texels without another Gaussian blur,
     * bilinear when enlarging. Depth and motion still describe one surface. */
    jitter: readonly [number, number] | "integrated";
    /** Previous sampled rgba16float output. Omit on first frame, discontinuity, camera cut or output resize. */
    history?: GpuTexture;
    /** Distinct storage rgba16float, same size as history, at least current size. Writes alpha 1. */
    output: GpuTexture;
    /** Current-frame weight at rest in [0,1], default 0.1. Motion and clipping can raise it. */
    blend?: number;
}

/** Temporal anti-aliasing and upscaling (TAA / TAAU, 自绘时域抗锯齿与超分辨率). Same pass as {@link Renderer.antialiasing}.
 * One GPU dispatch. No hidden frame state. Alternate two output textures per view, before UI and tone mapping.
 * For distant shimmer (远景闪烁) compare current to output before final scaling. See {@link AreaDownsample} for minification.
 * Foreground depth guides edge motion. Integrated inputs use local 3x3 bounds. For jittered points,
 * when history would be clipped, up to 28 additional depth reads and four
 * color reads look for isolated nearer samples on opposite sides (3–8 render pixels). They only bound history.
 * Sparse lines may still vanish. For same-frame coverage see {@link SpatialResolve}. Transparent layers and newly visible surfaces can retain history.
 * @example
 * const taa = new TemporalResolve();
 * // Use the actual projection jitter. Omit history on a cut.
 * taa.dispatch({ current, depth, motion, jitter, history, output });
 */
export class TemporalResolve {
    private readonly pipeline = createComputePipeline({ file: "nova/taa.slang", entry: "main", name: "nova taa" });
    private readonly sampler = createSampler({ filter: "linear", address: "clamp", name: "nova taa linear clamp" });

    /** Optional Halton projection shift in render pixels. Pass a zero-based frame and output width / render width.
     * Add clip.w * (2*x/renderWidth, -2*y/renderHeight) to clip.xy. Keep motion vectors unjittered. */
    static jitter(frame: number, ratio = 1): [number, number] {
        if (!Number.isSafeInteger(frame) || frame < 0 || !Number.isFinite(ratio) || ratio < 1) {
            throw new NovaError("NV-RENDER-0001", "TemporalResolve.jitter needs a nonnegative integer frame and finite output/render ratio >= 1");
        }
        const index = frame % Math.max(16, Math.ceil(8 * ratio * ratio)) + 1;
        return [halton(index, 2) - 0.5, halton(index, 3) - 0.5];
    }

    /** Resolve into output. Without history this only reconstructs the current samples. See {@link TemporalInputs}. */
    dispatch({ current, depth, motion, output, history, jitter, blend = 0.1 }: TemporalInputs): void {
        const fail = (reason: string): never => { throw new NovaError("NV-RENDER-0001", `TemporalResolve: ${reason}`); };
        if (this.pipeline.disposed) fail("pass disposed");
        if (jitter !== "integrated" && (!Array.isArray(jitter) || jitter.length !== 2 || !Number.isFinite(jitter[0]) || !Number.isFinite(jitter[1]) ||
            Math.abs(jitter[0]) > 0.5 || Math.abs(jitter[1]) > 0.5)) fail("jitter needs integrated or two pixel offsets in [-0.5,0.5]");
        if (!Number.isFinite(blend) || blend < 0 || blend > 1) fail("blend must be in [0,1]");
        const check = (name: string, t: GpuTexture, size: GpuTexture, format: string, alternate?: string) => {
            const write = name === "output";
            if (!t || t.disposed || t.depth !== 1 || t.arrayLayers !== 1 || !(t.usage & (write ? TextureUsage.Storage : TextureUsage.Sampled)) ||
                t.width !== size.width || t.height !== size.height || (t.format !== format && t.format !== alternate)) {
                fail(`${name} needs live ${write ? "storage" : "sampled"} 2D ${format}${alternate ? " or " + alternate : ""} at ${size?.width}x${size?.height}`);
            }
            if (!write && t === output) fail(`output aliases ${name}. Alternate two textures`);
        };
        check("current", current, current, "rgba16float");
        check("output", output, output, "rgba16float");
        check("depth", depth, current, "depth32float", "r32float");
        check("motion", motion, current, "rg16float", "rg32float");
        if (history !== undefined) check("history", history, output, "rgba16float");
        const { width, height } = output;
        if (width < current.width || height < current.height) fail("output smaller than current. See AreaDownsample for reduction");
        this.pipeline.dispatchThreads({
            current, history: history ?? current, depth, motion, output: output.uav, linearClamp: this.sampler,
            size: [width, height], renderSize: [current.width, current.height],
            jitter: jitter === "integrated" ? [0, 0] : [jitter[0], jitter[1]], integrated: jitter === "integrated" ? 1 : 0,
            blend, reset: history ? 0 : 1,
        }, [width, height]);
    }

    /** Release the pipeline and sampler. All input and output textures stay with the caller. */
    dispose(): void {
        if (!this.pipeline.disposed) this.pipeline.dispose();
        if (!this.sampler.disposed) this.sampler.dispose();
    }
}
