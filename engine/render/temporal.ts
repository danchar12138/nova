import { checkExposureState } from "./exposure";
import { type GpuBuffer, createComputePipeline, createSampler, TextureUsage, type GpuTexture } from "../gpu";
import { NovaError } from "../errors";

/** Halton low-discrepancy sequence value of `index` in `base`. */
function halton(index: number, base: number): number {
    let f = 1, r = 0;
    while (index > 0) { f /= base; r += f * (index % base); index = Math.floor(index / base); }
    return r;
}

/** @internal Default shared by Renderer and direct dispatch. */
export const DEFAULT_TEMPORAL_BLEND = 0.1;

/** @internal Validate the projection before recording any draws or binding resources. */
export function checkTemporalJitter(jitter: readonly [number, number]): void {
    if (!Array.isArray(jitter) || jitter.length !== 2 || !Number.isFinite(jitter[0]) || !Number.isFinite(jitter[1]) ||
        Math.abs(jitter[0]) > 0.5 || Math.abs(jitter[1]) > 0.5)
        throw new NovaError("NV-RENDER-0001", "TemporalResolve jitter needs two pixel offsets in [-0.5,0.5]");
}

/** @internal Same contract for a single point and an integrated frame. */
export function checkTemporalBlend(blend: number | undefined): void {
    if (blend === undefined || !Number.isFinite(blend) || blend < 0 || blend > 1)
        throw new NovaError("NV-RENDER-0001", "TemporalResolve blend needs the current frame weight in [0,1]");
}

/** Caller-owned 2D inputs for {@link TemporalResolve.dispatch}. Coordinates start at the top left. */
export interface TemporalInputs {
    /** Sampled opaque linear RGB in rgba16float. For varying exposure use historyScale or exposureState. */
    current: GpuTexture;
    /** Sampled reversed depth at current size, depth32float or r32float. Higher is nearer, zero is sky. Required with history. */
    depth?: GpuTexture;
    /** Sampled rg16float or rg32float at current size. Unjittered previous UV = current UV + motion. Required with history. */
    motion?: GpuTexture;
    /** Optional rg16float or rg32float reflected UV displacement relative to motion for point samples.
     * @effect 自定义时域抗锯齿叠加反射运动矢量。Add reflected displacement to surface motion during temporal reconstruction.
     * Zero outside mirrors. See {@link Renderer.mirrorMotion}. Use only with point samples and motion.
     * This is a candidate displacement. Coherent patches can retain surface motion when it fits
     * the history better. Omit this field and use motion alone to provide a single displacement.
     * @example taa.dispatch({ current, output, jitter, history, depth, motion, mirrorMotion }); */
    mirrorMotion?: GpuTexture;
    /** Optional sampled rgba16float at current size. RGB is unexposed incoming mirror radiance
     * integrated around the unjittered pixel center, alpha is ray count (2..64) or zero outside.
     * Used only as a contrast guide for point TAA. Color always comes from current and history.
     * @example taa.dispatch({current, output, jitter, mirrorLayer: renderer.mirrorLayer ?? undefined});
     */
    mirrorLayer?: GpuTexture;
    /** Projection shift in current pixels (+right,+down), each in [-0.5,0.5]. A texel samples its center minus this shift.
     * At native size, nonzero shifts reconstruct smooth gradients at the projected position (four texels and
     * four bilinear reads). The enclosing colors bound curvature correction. Isolated edges use a compact
     * transition. Upscaling widens to bilinear by 2x. Use "integrated" for a pixel average (已合成的空间采样),
     * bilinear at all scales. Depth and motion still describe one surface. */
    jitter: readonly [number, number] | "integrated";
    /** Previous sampled rgba16float output. Requires depth and motion. Omit on first frame, discontinuity, camera cut or output resize. */
    history?: GpuTexture;
    /** Optional previous reversed depth and its projection jitter for point TAA (遮挡解除、拖影).
     * Same render size as depth, sampled depth32float or r32float. Supply both with history.
     * Omit when projection depth ranges change or the previous guide is unavailable. */
    depthHistory?: { readonly depth: GpuTexture; readonly jitter: readonly [number, number] };
    /** Set only when the unjittered camera, geometry, illumination and layer inputs are unchanged.
     * Point samples and repeated integrated patterns then keep accumulating at stationary pixels without inferring independent motion
     * from a color edge or clipping a missed subpixel feature. Depth rejection stays active. Default false.
     * For local changes supply two uint32 masks of unchanged tiles in an 8 by 8 grid, row-major from top left,
     * least significant bit first. Include filtering support in changed regions. See GraphicsSnapshot.taaStableTiles. */
    stableInputs?: boolean | readonly [number, number];
    /** Fixed exposure ratio (曝光校正), current divided by previous. Default 1. Omit history across blackouts. */
    historyScale?: number;
    /** Optional GPU automatic exposure, in addition to historyScale. Borrowed Storage float4 buffer from
     * {@link HistogramExposure.run}, before metering the current frame. Reads x / w, rejects invalid ratios. */
    exposureState?: GpuBuffer;
    /** Distinct storage rgba16float, same size as history, at least current size. Writes alpha 1. */
    output: GpuTexture;
    /** Current-frame weight at rest in [0,1], default 0.1. Motion and clipping can raise it. */
    blend?: number;
}

/** Temporal anti-aliasing and upscaling (TAA / TAAU, 自绘时域抗锯齿与超分辨率). Same pass as {@link Renderer.antialiasing}.
 * One GPU dispatch. No hidden frame state. Alternate two output textures per view, before UI and tone mapping.
 * For distant shimmer (远景闪烁) compare current to output before final scaling. See {@link AreaDownsample} for minification.
 * Whole-pixel motion fetches the exact history texel. Matching colors pass through unless depth rejects history. History is clipped
 * along the segment from the measured color in YCoCg and mixed in linear RGB to preserve isolated HDR detail.
 * Foreground depth guides edge motion. Up to four extra bilinear history reads compare the local mean
 * and first moments to the current 3x3 neighbourhood. For point samples, motion of an untracked
 * layer needs local contrast and consistent depth. A missed subpixel run can look like a flat patch,
 * so history clipping still applies. Slow translucent detail may trail. Integrated inputs also test disagreement
 * across depth breaks. Their fractional motion raises current weight up to 0.6 before rejection to
 * limit repeated interpolation blur. Whole-pixel reprojection skips this adjustment. Slow detail
 * may shimmer more. For jittered points,
 * when history would be clipped, up to 28 additional depth reads and four
 * color reads look for isolated nearer samples on opposite sides (3–8 render pixels). They only bound history.
 * Optional depthHistory compares the previous reversed depth at the center's own motion. A nearer
 * patch (>12.5% depth increase, including geometry over sky) can reject history when both frames
 * support adjacent rows or columns of similar depth. If projection jitter alone can cross the edge,
 * check for the foreground now and background previously along the sample shift. Relative motion
 * up to 1/64 render pixel per axis can be indistinguishable from a stationary edge.
 * At a moving edge with a coherent foreground
 * the center can keep its own motion. This assumes comparable projections and modest axial motion.
 * Sparse lines may still vanish. For same-frame coverage see {@link SpatialResolve}. Transparent layers,
 * sky and thin surfaces can retain history. See {@link Renderer.taaDepthRejection} for the tradeoff.
 * @effect 按运动矢量重投影历史画面，减少细节闪烁与边缘锯齿。Reproject history to stabilize shimmering edges across frames.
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

    /** Resolve into output. Omit history, depth and motion together for current-only reconstruction (单帧重建).
     * See {@link TemporalInputs}. Validates all supplied textures, even on a cut.
     * @example taa.dispatch({ current, output, jitter: [0, 0] });
     */
    dispatch({ current, depth, motion, mirrorMotion, mirrorLayer, output, history, depthHistory, stableInputs = false, historyScale = 1, exposureState, jitter, blend = DEFAULT_TEMPORAL_BLEND }: TemporalInputs): void {
        const fail = (reason: string): never => { throw new NovaError("NV-RENDER-0001", `TemporalResolve: ${reason}`); };
        if (this.pipeline.disposed) fail("pass disposed");
        const offset = jitter === "integrated" ? [0, 0] as const : jitter;
        checkTemporalJitter(offset);
        checkTemporalBlend(blend);
        if (typeof stableInputs !== "boolean" && (!Array.isArray(stableInputs) || stableInputs.length !== 2 ||
            !Array.from(stableInputs).every(v => Number.isInteger(v) && v >= 0 && v <= 0xffffffff))) fail("stableInputs requires a boolean or two uint32 masks");
        if (!Number.isFinite(historyScale) || !Number.isFinite(Math.fround(historyScale)) || Math.fround(historyScale) <= 0)
            fail("historyScale needs a finite positive float32 ratio of current to previous exposure");
        if (exposureState !== undefined) checkExposureState(exposureState);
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
        if (history !== undefined && (depth === undefined || motion === undefined))
            fail("history needs depth and motion. Omit history for current-only reconstruction");
        if (depth !== undefined) check("depth", depth, current, "depth32float", "r32float");
        if (mirrorMotion !== undefined) {
            if (!motion || jitter === "integrated") fail("mirrorMotion needs point samples and motion");
            check("mirrorMotion", mirrorMotion, current, "rg16float", "rg32float");
        }
        if (mirrorLayer !== undefined) {
            if (jitter === "integrated") fail("mirrorLayer needs point samples");
            if (mirrorLayer === current || mirrorLayer === history) fail("mirrorLayer must be distinct from color inputs");
            check("mirrorLayer", mirrorLayer, current, "rgba16float");
        }
        if (motion !== undefined) check("motion", motion, current, "rg16float", "rg32float");
        if (history !== undefined) check("history", history, output, "rgba16float");
        if (depthHistory !== undefined) {
            if (!depthHistory || !history || jitter === "integrated") fail("depthHistory needs point samples and color history");
            if (depthHistory.depth === depth) fail("depthHistory aliases current depth");
            checkTemporalJitter(depthHistory.jitter);
            check("depthHistory.depth", depthHistory.depth, current, "depth32float", "r32float");
        }
        const { width, height } = output;
        if (width > 65535 || height > 65535) fail("output dimensions exceed 16 bits");
        if (width < current.width || height < current.height) fail("output smaller than current. See AreaDownsample for reduction");
        // Reset still reconstructs the centered layer. Keep unused history inputs out of GPU dependencies.
        const reuse = history !== undefined && blend < 1;
        this.pipeline.dispatchThreads({
            current, history: reuse ? history : current, depth: reuse ? depth : current, motion: reuse ? motion : current,
            output: output.uav, linearClamp: this.sampler,
            dimensions: [width + height * 65536, current.width + current.height * 65536],
            jitter: offset,
            stableTiles: typeof stableInputs === "boolean" ? [0xffffffff, 0xffffffff] : stableInputs,
            guides: (reuse ? 32 | (stableInputs ? 64 : 0) | (depthHistory ? 1 : 0) | (mirrorMotion ? 2 : 0) | (exposureState ? 16 : 0) : 0) |
                (mirrorLayer ? 4 : 0) | (jitter === "integrated" ? 8 : 0),
            ...(mirrorLayer ? { mirrorLayer } : {}),
            ...(reuse && mirrorMotion ? { mirrorMotion } : {}),
            ...(reuse && depthHistory ? { historyDepth: depthHistory.depth, historyJitter: depthHistory.jitter } : {}),
            ...(reuse && historyScale !== 1 ? { historyScale } : {}),
            ...(reuse && exposureState ? { exposureState } : {}),
            blend,
        }, [width, height]);
    }

    /** Release the pipeline and sampler. All input and output textures stay with the caller. */
    dispose(): void {
        if (!this.pipeline.disposed) this.pipeline.dispose();
        if (!this.sampler.disposed) this.sampler.dispose();
    }
}
