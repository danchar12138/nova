// Real-time path tracer settings and the static accumulation (PLAN 12.13 P10). `renderer.mode = "pt"`: the hybrid pipeline (visibility buffer,
// ReSTIR DI for the light cloud, a denoiser) with multi bounce paths in place of the one bounce of diffuse GI and of the mirror reflections. The
// path code is lib/shaders/nova/ptcore.slang, the same the reference path tracer runs. While the view stands still the noisy frames are summed up and,
// once `accumulateAfter` of them are there, their average replaces the denoised image: the picture converges to the reference.
import { holdExit, renderConfig } from "../app";
import { ComputePipeline, GpuTexture, TextureUsage, createComputePipeline, createTexture } from "../gpu";

/**
 * Settings of the real-time path tracer (`renderer.pt`).
 *
 * @example
 * renderer.mode = "pt";
 * renderer.pt.bounces = 4;
 * renderer.pt.accumulate = true;   // converge toward the reference while the view stands still
 */
export class PtSettings {
    /** Path vertices after the first surface: 1 = one bounce (like hybrid mode's GI), each further one adds a scattering event. Default 3. */
    bounces = (renderConfig.extra.ptBounces as number | undefined) ?? 3;
    /** Sum noisy frames while the view stands still and show their average (converges to the reference). */
    accumulate = (renderConfig.extra.ptAccumulate as boolean | undefined) ?? true;
    /** Frames of stillness before the average replaces the denoised image (fewer frames are noisier than the denoiser's result). */
    accumulateAfter = (renderConfig.extra.ptAccumulateAfter as number | undefined) ?? 48;
    /** Frames to accumulate before the run may end (the engine's `spp=` option; 0 = accumulate for as long as the view stands still). */
    spp = renderConfig.spp;
}

/**
 * Static accumulation of the real-time path tracer.
 *
 * @example
 * const accumulator = new PtAccumulator();
 * accumulator.begin(viewKey, [width, height], renderer.pt);   // restarts the sum when `viewKey` changed
 * accumulator.add(hdr, [width, height]);
 */
export class PtAccumulator {
    /** Frames in the sum for the current view. */
    frames = 0;
    private accum: GpuTexture | null = null;
    private accumKey = "";
    private lastKey = Number.NaN;
    private accumulatePipeline: ComputePipeline | null = null;
    private showPipeline: ComputePipeline | null = null;

    /** True when the average (not the denoised frame) is what this frame shows. */
    shown = false;

    /** Called with the frame's view key before the resolve pass: restarts the sum when anything changed. Returns the number of frames so far. */
    begin(key: number, size: [number, number], settings: PtSettings): void {
        const sizeKey = `${size[0]}x${size[1]}`;
        if (!this.accum || this.accumKey !== sizeKey) {
            this.accum?.dispose();
            this.accum = createTexture({ width: size[0], height: size[1], format: "rgba32float", usage: TextureUsage.Storage, name: "nova pt accumulation" });
            this.accumKey = sizeKey;
            this.lastKey = Number.NaN;
        }
        if (key !== this.lastKey) {
            this.lastKey = key;
            this.frames = 0;
        }
        if (settings.spp > 0) holdExit(this.frames < settings.spp);
    }

    /** Adds the frame in `hdr` (the raw noisy radiance the resolve pass wrote) to the sum. */
    add(hdr: GpuTexture, size: [number, number]): void {
        this.accumulatePipeline ??= createComputePipeline({ file: "nova/pt_accum.slang", entry: "accumulate", name: "nova pt accumulate" });
        this.accumulatePipeline.dispatchThreads({ hdr: hdr.uav, accum: this.accum!.uav, size, count: this.frames }, [size[0], size[1]]);
        this.frames++;
    }

    /** Replaces `hdr` with the average of the sum. */
    show(hdr: GpuTexture, size: [number, number]): void {
        this.showPipeline ??= createComputePipeline({ file: "nova/pt_accum.slang", entry: "show", name: "nova pt show" });
        this.showPipeline.dispatchThreads({ hdr: hdr.uav, accum: this.accum!.uav, size, count: this.frames }, [size[0], size[1]]);
    }

    dispose(): void {
        this.accum?.dispose();
        this.accum = null;
        this.accumulatePipeline?.dispose(); this.showPipeline?.dispose();
        this.accumulatePipeline = this.showPipeline = null;
        this.frames = 0;
        this.shown = false;
        holdExit(false);
    }
}
