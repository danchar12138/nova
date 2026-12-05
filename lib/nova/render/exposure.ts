// Histogram auto exposure (shader: nova/exposure.slang).
import { BufferUsage, createBuffer, createComputePipeline, type ComputePipeline, type GpuBuffer, type GpuTexture } from "../gpu";

/** Settings of one auto exposure update (see {@link HistogramExposure.run}). */
export interface ExposureUpdate {
    /** Exposed linear HDR image to measure. */
    hdr: GpuTexture;
    /** Exposure state buffer: element 0, x = multiplier (the contract of the lighting passes), y = measured average luminance, z = target. */
    state: GpuBuffer;
    /** Size of `hdr` in pixels. */
    size: readonly [number, number];
    /** Seconds since the last update. */
    deltaTime: number;
    /** Luminance the average is moved to (0.18 = mid grey). */
    key: number;
    /** Limits of the multiplier. */
    range: readonly [number, number];
    /** Adaptation speed, 1 / seconds. */
    speed: number;
    /** Jump to the target instead of adapting. */
    reset: boolean;
}

/**
 * Auto exposure from a 256 bin histogram of log2 luminance (-9 .. +9 stops, 0.07 stops per bin): the exposure is moved toward
 * `key / average`, where the average is taken over the 40th to 90th percentile of the pixels, weighted toward the image center. Compared
 * with a plain average it ignores the darkest 40 percent and the brightest 10 percent (a dark floor or a small sun do not decide the
 * exposure) and does not jump when a few pixels change.
 *
 * @example
 * ```ts
 * const exposure = new HistogramExposure();
 * const state = createBuffer({ size: 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "exposure state" });
 * state.write(new Float32Array([1, 1, 1, 0]));
 * // every frame, with the exposed HDR image `hdr`:
 * // exposure.run({ hdr, state, size: [hdr.width, hdr.height], deltaTime: 1 / 60, key: 0.18, range: [1 / 64, 64], speed: 2, reset: false });
 * ```
 */
export class HistogramExposure {
    /** Lower end of the histogram, log2 luminance. */
    static readonly minLog = -9;
    /** Stops covered by the histogram. */
    static readonly logRange = 18;
    /** Percentile range averaged (fractions of the pixel count). */
    lowPercent = 0.4;
    highPercent = 0.9;

    private histogramPipeline: ComputePipeline | null = null;
    private resolvePipeline: ComputePipeline | null = null;
    private bins: GpuBuffer | null = null;

    /** Measures `hdr` and updates `state` (two dispatches). */
    run(u: ExposureUpdate): void {
        this.histogramPipeline ??= createComputePipeline({ file: "nova/exposure.slang", entry: "histogram", name: "nova exposure histogram" });
        this.resolvePipeline ??= createComputePipeline({ file: "nova/exposure.slang", entry: "resolve", name: "nova exposure resolve" });
        if (!this.bins) {
            this.bins = createBuffer({ size: 256 * 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova exposure histogram" });
            this.bins.write(new Uint32Array(256));
        }
        const common = {
            hdr: u.hdr, bins: this.bins.uav, size: [u.size[0], u.size[1]], minLog: HistogramExposure.minLog, logRange: HistogramExposure.logRange,
        };
        this.histogramPipeline.dispatch(common, [64, 36, 1]);
        this.resolvePipeline.dispatch({
            ...common, state: u.state.uav, deltaTime: u.deltaTime, key: u.key, minExposure: u.range[0], maxExposure: u.range[1], speed: u.speed,
            reset: u.reset ? 1 : 0, lowPercent: this.lowPercent, highPercent: this.highPercent,
        }, [1, 1, 1]);
    }

    /** Frees the GPU objects. */
    dispose(): void {
        this.histogramPipeline?.dispose();
        this.resolvePipeline?.dispose();
        this.bins?.dispose();
        this.histogramPipeline = this.resolvePipeline = null;
        this.bins = null;
    }
}
