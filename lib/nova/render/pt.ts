// Real-time path tracer settings and the static accumulation. `renderer.mode = "pt"`: the hybrid pipeline (visibility buffer,
// ReSTIR DI for the light cloud, a denoiser) with multi bounce paths in place of the one bounce of diffuse GI and of the mirror reflections. The
// path code is lib/shaders/nova/ptcore.slang, the same the reference path tracer runs. While the view stands still the noisy frames are summed up and,
// once `accumulateAfter` of them are there, their average replaces the denoised image: the picture converges to the reference.
import { holdExit, renderConfig } from "../app";
import type { GpuBuffer, GpuTexture } from "../gpu";
import { SpatialResolve } from "./spatial";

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

/** Static path tracing owns convergence and exit policy. The linear sum is shared with raster and custom graphs.
 * @example accumulator.begin(viewKey, hdr, renderer.pt); accumulator.add(hdr); accumulator.show(hdr);
 */
export class PtAccumulator {
    private readonly sum = new SpatialResolve();
    private lastKey = Number.NaN;
    private width = 0;
    private height = 0;

    get frames(): number { return this.sum.count; }

    begin(key: number, hdr: GpuTexture, settings: PtSettings): void {
        if (key !== this.lastKey || this.width !== hdr.width || this.height !== hdr.height) {
            this.lastKey = key;
            this.width = hdr.width;
            this.height = hdr.height;
            this.sum.reset();
        }
        if (settings.spp > 0) holdExit(this.frames < settings.spp);
    }

    /** See {@link SpatialResolve.add} for changing automatic exposure. */
    add(hdr: GpuTexture, exposureState?: GpuBuffer): void { this.sum.add(hdr, exposureState); }
    /** See {@link SpatialResolve.resolve}. Use the same state as add before metering. */
    show(hdr: GpuTexture, exposureState?: GpuBuffer): void { this.sum.resolve(hdr, exposureState); }

    dispose(): void {
        this.sum.dispose();
        holdExit(false);
    }
}
