// ReSTIR GI : spatiotemporal reuse of the one-bounce indirect light of the hybrid and path tracing modes. The resolve pass traces one
// cosine weighted bounce per pixel and writes it as a reservoir (shaders: shaders/nova/restirgi*.slang); two compute passes after it resample the
// reservoirs over time (temporal) and over neighbouring pixels (spatial) and correct the lighting the resolve pass wrote.
import { renderConfig } from "../app";
import { BufferUsage, ComputePipeline, GpuBuffer, GpuTexture, createBuffer, createComputePipeline } from "../gpu";

/**
 * Settings and resources of ReSTIR GI (`renderer.restirGi`): the reservoirs of the indirect bounce, resampled over time and over neighbouring pixels with the
 * Jacobian of the change of receiver, a visibility ray for every reused sample and an unbiased normalisation. Active in `mode=pt` (the first vertex of
 * the diffuse path is the reused sample) and, with `hybrid`, in `mode=hybrid` (the sample is the hit of the one traced ray), 128 bytes per render pixel for two reservoir and two receiver buffers.
 *
 * @example
 * renderer.mode = "hybrid";
 * renderer.restirGi.enabled = true;        // compare with the plain one-sample estimate
 * renderer.restirGi.hybrid = true;         // opt into reuse in hybrid as well
 * renderer.restirGi.spatialNeighbors = 5;  // neighbouring reservoirs merged per pixel and frame (0: temporal reuse only)
 */
export class RestirGi {
    /** Reuse the indirect bounce samples in `mode=pt` (and in `mode=hybrid` when {@link RestirGi.hybrid} is set). Check {@link GraphicsSnapshot.restirGi} via {@link ctl.graphics.get}. Off by default. Compare `render.restirGi` on the same trajectory for noise, bias and cost. */
    enabled = (renderConfig.extra.restirGi as boolean | undefined) ?? false;
    /** Allow {@link RestirGi.enabled} in hybrid with {@link Renderer.rayTracedGi}. Check {@link GraphicsSnapshot.restirGi}. */
    hybrid = (renderConfig.extra.restirGiHybrid as boolean | undefined) ?? false;
    /** Temporal reuse: merge with the reservoir of the previous frame (default true). */
    temporal = true;
    /** Maximum number of candidates a reservoir stands for after the temporal pass, which sets how long old samples stay (default 12 frames). */
    historyCap = 12;
    /** Neighbouring reservoirs merged per pixel by the spatial pass, 0..8 (default 5). */
    spatialNeighbors = 5;
    /** Radius of the spatial neighbourhood in pixels (default 20). */
    spatialRadius = 20;

    private res: [GpuBuffer | null, GpuBuffer | null] = [null, null];
    private geo: [GpuBuffer | null, GpuBuffer | null] = [null, null];
    private sizeKey = "";
    private parity = 0;
    private fresh = true;
    private pipelines: { temporal: ComputePipeline; spatial: ComputePipeline; touch: ComputePipeline } | null = null;

    /** Both reuse passes submitted this frame. See {@link GraphicsSnapshot.restirGi} for skipped frames. */
    get ran(): boolean { return this.historyBound !== null; }
    /** @internal Null before submission, false when starting without a previous reservoir. */
    historyBound: boolean | null = null;

    /** @internal Only consecutive submissions can share a reservoir. */
    beginFrame(): void {
        if (!this.ran) this.reset();
        this.historyBound = null;
    }

    /**
     * @internal Allocates the reservoirs for a render size and returns the heap indices (reservoir buffer, receiver buffer) of this frame's pair for the
     * resolve pass, which writes the initial samples there.
     */
    prepare(width: number, height: number): [number, number] {
        const key = `${width}x${height}`;
        if (key !== this.sizeKey) {
            this.release();
            const make = (name: string): GpuBuffer => createBuffer({ size: width * height * 32, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name });
            this.res = [make("nova restirgi reservoirs 0"), make("nova restirgi reservoirs 1")];
            this.geo = [make("nova restirgi receivers 0"), make("nova restirgi receivers 1")];
            this.sizeKey = key;
            this.fresh = true;
        }
        this.pipelines ??= {
            temporal: createComputePipeline({ file: "nova/restirgi_temporal.slang", entry: "main", name: "nova restirgi temporal" }),
            spatial: createComputePipeline({ file: "nova/restirgi_spatial.slang", entry: "main", name: "nova restirgi spatial" }),
            touch: createComputePipeline({ file: "nova/restirgi_touch.slang", entry: "main", name: "nova restirgi touch" }),
        };
        const cur = this.parity;
        // The resolve pass reaches the buffers through a table: the GPU layer must see them as read-write before it runs.
        this.pipelines.touch.dispatch({ res: this.res[cur]!.uav, geo: this.geo[cur]!.uav }, [1]);
        return [this.res[cur]!.uavIndex, this.geo[cur]!.uavIndex];
    }

    /** @internal Temporal and spatial reuse after the resolve pass; `cameraCut` drops the history. */
    run(inputs: Record<string, unknown>, targets: { exposureState: GpuBuffer; diffuseSignal: GpuTexture; diffuseFactor: GpuTexture; viewZ: GpuTexture; motion: GpuTexture; output: GpuTexture; signalOnly?: boolean },
        size: readonly [number, number], cameraCut: boolean): void {
        const pl = this.pipelines;
        if (!pl) return;
        const cur = this.parity, prev = 1 - this.parity;
        const reuse = !this.fresh && !cameraCut && this.temporal;
        pl.temporal.dispatchThreads({
            ...inputs, size, motion: targets.motion.uav, resCur: this.res[cur]!.uav, resPrev: this.res[prev]!.uav, geoCur: this.geo[cur]!.uav, geoPrev: this.geo[prev]!.uav,
            fresh: reuse ? 0 : 1, historyCap: Math.max(1, this.historyCap),
        }, [size[0], size[1]]);
        pl.spatial.dispatchThreads({
            ...inputs, signalOnly: Number(!!targets.signalOnly), resCur: this.res[cur]!.uav, geoCur: this.geo[cur]!.uav, diffuseSignal: targets.diffuseSignal.uav, diffuseFactor: targets.diffuseFactor.uav,
            viewZ: targets.viewZ.uav, output: targets.output.uav, exposureState: targets.exposureState, neighbors: Math.max(0, Math.min(8, Math.round(this.spatialNeighbors))), radius: Math.max(1, this.spatialRadius),
        }, [size[0], size[1]]);
        this.parity = prev;
        this.fresh = false;
        this.historyBound = reuse;
    }

    /** @internal Drops the temporal history (the next frame starts from its own samples). */
    reset(): void { this.fresh = true; }

    private release(): void {
        for (const b of [...this.res, ...this.geo]) b?.dispose();
        this.res = [null, null];
        this.geo = [null, null];
        this.sizeKey = "";
        this.historyBound = null;
        this.reset();
    }

    /** @internal Released by the owning Renderer. */
    dispose(): void {
        this.release();
        this.pipelines?.temporal.dispose();
        this.pipelines?.spatial.dispose();
        this.pipelines?.touch.dispose();
        this.pipelines = null;
    }
}
