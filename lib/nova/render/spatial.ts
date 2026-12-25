import { createComputePipeline, createTexture, TextureUsage, type ComputePipeline, type GpuTexture } from "../gpu";
import { NovaError } from "../errors";

/** Same-frame supersampling (空间超采样) or accumulation across frames on a custom graph.
 * Pass linear RGBA at one exposure, premultiplied for transparency. A nonfinite texel contributes zero.
 * Caller owns all inputs and outputs. Each add and resolve records one dispatch. Scratch costs 16 bytes/pixel.
 * For built-in raster set {@link Renderer.antialiasing} directly. See {@link TemporalResolve} for reprojection.
 * @example
 * const sum = new SpatialResolve();
 * for (const shift of SpatialResolve.rotated4()) { drawSample(shift); sum.add(hdr); }
 * sum.resolve(hdr); // before tone mapping and UI
 * sum.dispose();
 */
export class SpatialResolve {
    private scratch?: GpuTexture;
    private accumulate?: ComputePipeline;
    private average?: ComputePipeline;
    private samples = 0;

    /** Four projection shifts in render pixels (+right,+down), one per quarter on each axis.
     * Add clip.w * (2*x/width,-2*y/height) to clip.xy. Each texel samples center minus shift.
     * Reduces missed horizontal and vertical features. Edges aligned to the rotated grid can still alias. */
    static rotated4(): [number, number][] {
        return [[-.125,-.375],[.375,-.125],[-.375,.125],[.125,.375]];
    }

    /** Number of equal-weight inputs since reset. */
    get count(): number { return this.samples; }

    /** Start a new sum, retaining scratch for the next add at the same size. */
    reset(): void { this.samples = 0; }

    private check(t: GpuTexture): void {
        if (!t || t.disposed || t.depth !== 1 || t.arrayLayers !== 1 || !(t.usage & TextureUsage.Storage) ||
            (t.format !== "rgba16float" && t.format !== "rgba32float")) {
            throw new NovaError("NV-RENDER-0001", "SpatialResolve needs live storage 2D rgba16float or rgba32float");
        }
        if (this.samples && (this.scratch!.width !== t.width || this.scratch!.height !== t.height)) {
            throw new NovaError("NV-RENDER-0001", "SpatialResolve size changed within a sum, reset before adding a new size");
        }
    }

    /** Add a live storage 2D rgba16float or rgba32float texture. Reuse it after this call. */
    add(hdr: GpuTexture): void {
        this.check(hdr);
        const { width, height } = hdr;
        if (this.scratch?.width !== width || this.scratch.height !== height) {
            this.scratch?.dispose();
            this.scratch = createTexture({ width, height, format: "rgba32float", usage: TextureUsage.Storage, name: "nova linear sum" });
        }
        this.accumulate ??= createComputePipeline({ file: "nova/spatial.slang", entry: "accumulate", name: "nova linear sum" });
        this.accumulate.dispatchThreads({ hdr: hdr.uav, accum: this.scratch.uav, size: [width,height], count: this.samples }, [width,height]);
        this.samples++;
    }

    /** Write the mean to matching storage RGBA16F/32F, including a previous input. Keeps the sum. */
    resolve(output: GpuTexture): void {
        if (!this.samples) throw new NovaError("NV-RENDER-0001", "SpatialResolve needs add() before resolve()");
        this.check(output);
        this.average ??= createComputePipeline({ file: "nova/spatial.slang", entry: "show", name: "nova linear mean" });
        const size: [number, number] = [output.width, output.height];
        this.average.dispatchThreads({ hdr: output.uav, accum: this.scratch!.uav, size, count: this.samples }, size);
    }

    /** Release scratch and pipelines. A later add starts fresh. */
    dispose(): void {
        this.reset();
        this.scratch?.dispose(); this.scratch = undefined;
        this.accumulate?.dispose(); this.accumulate = undefined;
        this.average?.dispose(); this.average = undefined;
    }
}
