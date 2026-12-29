import { BufferUsage, createBuffer, type GpuBuffer, createComputePipeline, createTexture, TextureUsage, type ComputePipeline, type GpuTexture } from "../gpu";
import { checkExposureState } from "./exposure";
import { NovaError } from "../errors";

/** Same-frame supersampling (空间超采样) or accumulation across frames on a custom graph.
 * Pass linear RGBA at one exposure, premultiplied for transparency. A nonfinite texel contributes zero.
 * Caller owns all inputs and outputs. Each add and resolve records one dispatch. Scratch costs 16 bytes/pixel.
 * If all inputs are available together, use {@link SpatialResolve.combine} for a single pass without an image sum.
 * For raster or hybrid NRD coverage set {@link Renderer.antialiasing} directly. See {@link TemporalResolve} for reprojection.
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
    private sourceTable?: GpuBuffer;
    private combinePass?: ComputePipeline;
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

    /** @internal Include both passes when the packaged view starts at one sample. */
    prepareSum(): void {
        this.accumulate ??= createComputePipeline({ file: "nova/spatial.slang", entry: "accumulate", name: "nova linear sum" });
        this.average ??= createComputePipeline({ file: "nova/spatial.slang", entry: "show", name: "nova linear mean" });
    }

    /** Add a live storage 2D rgba16float or rgba32float texture. Reuse it after this call.
     * Optional borrowed {@link HistogramExposure} state before metering removes its current multiplier
     * (x, positive) from RGB. Keep fixed exposure constant. Clipped samples cannot be recovered. */
    add(hdr: GpuTexture, exposureState?: GpuBuffer): void {
        this.check(hdr);
        if (exposureState !== undefined) checkExposureState(exposureState);
        const { width, height } = hdr;
        if (this.scratch?.width !== width || this.scratch.height !== height) {
            this.scratch?.dispose();
            this.scratch = createTexture({ width, height, format: "rgba32float", usage: TextureUsage.Storage, name: "nova linear sum" });
        }
        this.prepareSum();
        this.accumulate!.dispatchThreads({ hdr: hdr.uav, accum: this.scratch.uav, size: [width,height], count: this.samples,
            ...(exposureState ? { autoExposure: 1, exposureState } : {}) }, [width,height]);
        this.samples++;
    }

    /** Write the mean to matching storage RGBA16F/32F, including a previous input. Keeps the sum.
     * Pass the optional state from {@link add} to apply its current automatic multiplier to RGB. */
    resolve(output: GpuTexture, exposureState?: GpuBuffer): void {
        if (!this.samples) throw new NovaError("NV-RENDER-0001", "SpatialResolve needs add() before resolve()");
        this.check(output);
        if (exposureState !== undefined) checkExposureState(exposureState);
        const size: [number, number] = [output.width, output.height];
        this.average!.dispatchThreads({ hdr: output.uav, accum: this.scratch!.uav, size, count: this.samples,
            ...(exposureState ? { autoExposure: 1, exposureState } : {}) }, size);
    }

    /** @internal Record this fixed pipeline for runtime toggles without allocating frame images. */
    prepareCombine(): void {
        this.combinePass ??= createComputePipeline({ file: "nova/coverage_layer.slang", entry: "main", name: "nova spatial combine" });
    }

    /** Average equal-sized linear RGBA16F/32F images (多图合成) in one dispatch, with a 4-byte index per source.
     * Inputs need Sampled usage. The storage output may replace the last input, which then only needs Storage.
     * Nonfinite texels contribute zero. Independent of add(), count and reset().
     * @example sum.combine([left, right], right);
     */
    combine(inputs: readonly GpuTexture[], output: GpuTexture): void {
        if (!Array.isArray(inputs) || !inputs.length)
            throw new NovaError("NV-RENDER-0001", "SpatialResolve.combine needs at least one input");
        const inPlace = inputs[inputs.length - 1] === output;
        const sources = inputs.slice(0, inputs.length - Number(inPlace));
        const check = (t: GpuTexture, write: boolean, i: number) => {
            if (!t || t.disposed || t.depth !== 1 || t.arrayLayers !== 1 || (t.format !== "rgba16float" && t.format !== "rgba32float") ||
                !(t.usage & (write ? TextureUsage.Storage : TextureUsage.Sampled)) || t.width !== output.width || t.height !== output.height ||
                (!write && t === output)) throw new NovaError("NV-RENDER-0001", `SpatialResolve.combine needs matching 2D RGBA16F/32F ${write ? "storage output" : `sampled input[${i}] distinct from output`}`);
        };
        check(output, true, -1);
        for (const [i, source] of sources.entries()) check(source, false, i);
        this.prepareCombine();
        const size: [number, number] = [output.width, output.height];
        const sizeBytes = Math.max(1, sources.length) * 4;
        if (!this.sourceTable || this.sourceTable.size < sizeBytes) {
            const table = createBuffer({ size: sizeBytes, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova spatial inputs" });
            this.sourceTable?.dispose(); this.sourceTable = table;
        }
        this.sourceTable.writeTextureIndices(sources, "sampled");
        this.combinePass!.dispatchThreads({ sources: this.sourceTable, output: output.uav, size, count: inputs.length, inPlace: Number(inPlace) }, size);
        this.sourceTable.sampledTextures = [];
    }

    /** Release scratch and pipelines. A later add starts fresh. */
    dispose(): void {
        this.reset();
        this.scratch?.dispose(); this.scratch = undefined;
        this.accumulate?.dispose(); this.accumulate = undefined;
        this.average?.dispose(); this.average = undefined;
        this.sourceTable?.dispose(); this.sourceTable = undefined;
        this.combinePass?.dispose(); this.combinePass = undefined;
    }
}

/** Projection offsets in render pixels, +right/+down. The texel samples its center minus each offset. */
export type ProjectionShifts = readonly (readonly [number, number])[];

/** @internal Shared validation for project visibility tables and renderer sampling. */
export function checkShifts(shifts: ProjectionShifts, coverage: boolean): void {
    if (!Array.isArray(shifts) || !shifts.length || (coverage && shifts.length > 32))
        throw new NovaError("NV-RENDER-0001", coverage ? "coverage needs 1..32 projection shifts" : "antialiasing needs taa, none, {jitter}, {coverage}, {samples, temporalBlend} or nonempty projection shifts");
    for (let i = 0; i < shifts.length; i++) {
        const shift = shifts[i];
        if (!Array.isArray(shift) || shift.length !== 2 || !Number.isFinite(shift[0]) || !Number.isFinite(shift[1]) ||
            Math.abs(shift[0]) > .5 || Math.abs(shift[1]) > .5)
            throw new NovaError("NV-RENDER-0001", `projection shift [${i}] needs two finite offsets in [-0.5,0.5] render pixels`);
    }
}

/** Group equal per-pixel visibility IDs for custom shading (几何覆盖采样). See {@link Renderer.antialiasing}.
 * In Slang import nova.coverage, bind the table as StructuredBuffer<CoverageSample>, set remaining = coverageMask(table),
 * then call takeCoverage(table, pixel, remaining) until remaining is zero. Each group supplies surface (uint2), mask
 * (sample i is bit i) and mean projection shiftPx. The first group includes the last sample. Shade once per group,
 * weight by countbits(mask) / float(table[0].count). The centroid can miss texture variation and cutout holes.
 * To shade a group at full rate, call takeCoverageSample(table, group) while group.mask != 0. Each call
 * removes its highest bit and returns a single-sample group with the original shift, without new visibility reads.
 * Each group scans remaining samples. N distinct surfaces cost N*(N+1)/2 visibility reads per pixel.
 * @example
 * const coverage = new CoverageSamples();
 * const table = coverage.bind(visibilityTextures, shifts);
 * shade.dispatchThreads({ table, output: hdr.uav }, [hdr.width, hdr.height]);
 * coverage.dispose();
 */
export class CoverageSamples {
    private table?: GpuBuffer;

    /** Bit width of the first ID for lossless r32uint visibility (无损可见性压缩), or null if rg32uint is needed.
     * Both maxima are inclusive, unsigned 32-bit. For (instance+1, triangle) include hidden slots in the index range.
     * @example const lowBits = CoverageSamples.packedBits(instanceCount, Math.max(0, maxTrianglesPerMesh - 1));
     */
    static packedBits(maxX: number, maxY: number): number | null {
        if (!Number.isInteger(maxX) || !Number.isInteger(maxY) || maxX < 0 || maxY < 0 || maxX > 0xffffffff || maxY > 0xffffffff)
            throw new NovaError("NV-RENDER-0001", "CoverageSamples.packedBits needs two inclusive unsigned 32-bit maxima");
        const bits = Math.max(1, 32 - Math.clz32(maxX));
        return bits <= 31 && bits <= Math.clz32(maxY) ? bits : null;
    }

    /** Borrow 1..32 equal-sized sampled rg32uint textures, each texel a pair of IDs stable across projections.
     * May mix r32uint packed by nova.coverage packCoverageID(uint2(x,y), lowBits) with the same lowBits (1..31).
     * Check maxima before drawing with {@link CoverageSamples.packedBits}. Contents are not read back or validated.
     * Omit lowBits or use null for all rg32uint. Use loadCoverageID(table[i], pixel) for either format.
     * Projection shifts in render pixels (+right,+down) from -0.5 to 0.5. Sample location = center minus shift.
     * Returns a borrowed GPU table (16 bytes/sample) valid until next bind or disposal. */
    bind(visibility: readonly GpuTexture[], shifts: ProjectionShifts, lowBits: number | null = null): GpuBuffer {
        checkShifts(shifts, true);
        if (lowBits !== null && (!Number.isInteger(lowBits) || lowBits < 1 || lowBits > 31))
            throw new NovaError("NV-RENDER-0001", "coverage lowBits needs 1..31 for packed r32uint IDs");
        const count = shifts.length;
        if (!Array.isArray(visibility) || visibility.length !== count) throw new NovaError("NV-RENDER-0001", "coverage needs one visibility texture per projection shift");
        const data = new Float32Array(4 * count), words = new Uint32Array(data.buffer);
        for (let i = 0; i < count; i++) {
            const t = visibility[i];
            const bits = t?.format === "r32uint" ? lowBits : 0;
            if (!t || t.disposed || t.depth !== 1 || t.arrayLayers !== 1 || !(t.usage & TextureUsage.Sampled) ||
                (t.format !== "rg32uint" && t.format !== "r32uint") || bits === null || t.srvIndex >= 2**27 ||
                t.width !== visibility[0]!.width || t.height !== visibility[0]!.height)
                throw new NovaError("NV-RENDER-0001", `coverage visibility[${i}] needs matching live sampled 2D rg32uint or r32uint with lowBits (27-bit SRV)`);
            words[4*i] = t.srvIndex | (bits << 27);
            words[4*i+1] = count;
            data.set(shifts[i]!, 4*i+2);
        }
        if (this.table?.size !== data.byteLength) {
            this.table?.dispose();
            this.table = createBuffer({ size: data.byteLength, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova coverage" });
        }
        this.table.sampledTextures = [...visibility];
        this.table.write(data);
        return this.table;
    }

    /** Release the sample table. The project retains all visibility textures. */
    dispose(): void { this.table?.dispose(); this.table = undefined; }
}
