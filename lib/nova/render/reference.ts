// The reference path tracer driver (PLAN 4.9, P7): builds the acceleration structures of the scene and accumulates samples with
// lib/shaders/nova/pathtrace.slang. Public API of nova: `renderer.mode = "reference"` selects it, `renderer.reference` configures it.
import { holdExit, renderConfig } from "../app";
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createTexture, nativeService, rayTracingSupported,
} from "../gpu";
import type { SceneAccel } from "./accel";
import { NovaError } from "../errors";

/** GPU resources the path tracer reads (all owned by the renderer). */
export interface ReferenceInputs {
    frame: GpuBuffer;
    instances: GpuBuffer;
    materials: GpuBuffer;
    lights: GpuBuffer;
    env: GpuBuffer;
    dfg: GpuTexture;
    linearClamp: GpuSampler;
}

/**
 * Settings and state of the reference path tracer (`renderer.reference`).
 *
 * @example
 * renderer.mode = "reference";
 * renderer.reference.spp = 256;           // converge to 256 samples per pixel
 * renderer.reference.maxBounces = 6;
 */
export class ReferenceTracer {
    /** Samples per pixel to converge to (the engine's `spp=` option; 0 = accumulate for as long as the camera and scene stand still). */
    spp = renderConfig.spp;
    /** Index of the first sample (nova.json `render.sampleOffset`): another offset gives an independent estimate of the same image (convergence checks). */
    sampleOffset = (renderConfig.extra.sampleOffset as number | undefined) ?? 0;
    /** Samples per pixel added per frame; 0 adapts it to the GPU time (about 12 ms per frame interactively, 150 ms when `spp` is set). */
    samplesPerFrame = renderConfig.spf;
    /** Longest path: number of bounces after the camera ray. */
    maxBounces = 8;
    /** Fireflies: luminance (after exposure, 1.0 = diffuse white) a single sample is clamped to; 0 = no clamp. */
    maxRadiance = 32;
    /** Optional thin-lens camera basis, radius/focus and centered shutter translation (all lengths in metres). */
    cinemaLens: { right: [number, number, number, number]; up: [number, number, number, number]; travel: [number, number, number, number] } | null = null;
    /** Samples per pixel accumulated for the current view. */
    samples = 0;

    private readonly pipelines = new Map<string, ComputePipeline>();
    private accum: GpuTexture | null = null;
    private accumSize = "";
    private lastKey = Number.NaN;
    private lastLens = "";
    private lensBuffer: GpuBuffer | null = null;
    private spf = 1;
    private lastTimingFrame = 0;
    private gpuEma = 0;

    /** True once `spp` samples are accumulated (never true while `spp` is 0). */
    get converged(): boolean {
        return this.spp > 0 && this.samples >= this.spp;
    }

    /** Whether this GPU can run the tracer (DXR 1.1 ray queries). */
    static get supported(): boolean {
        return rayTracingSupported();
    }

    /**
     * Adds samples for this frame. `key` identifies everything that changes the image (camera, lights, scene): a different key restarts the
     * accumulation. `accel` is the up to date acceleration structure of the scene.
     */
    render(accel: SceneAccel, key: number, inputs: ReferenceInputs, output: GpuTexture, size: [number, number], frameIndex: number, detailDefines: string[] = []): void {
        if (!ReferenceTracer.supported) {
            throw new NovaError("NV-RENDER-0001", "renderer.mode = \"reference\" needs a GPU with DXR 1.1 ray queries; this one has none (use mode=raster)");
        }
        const lens = this.cinemaLens;
        const defines = lens ? [...detailDefines, "NOVA_CINEMA_CAMERA"] : detailDefines;
        const variant = defines.join("+");
        let pipeline = this.pipelines.get(variant);
        if (!pipeline) {
            pipeline = createComputePipeline({ file: "nova/pathtrace.slang", entry: "main", name: "nova path tracer",
                defines });
            this.pipelines.set(variant, pipeline);
        }
        const sizeKey = `${size[0]}x${size[1]}`;
        if (!this.accum || this.accumSize !== sizeKey) {
            this.accum?.dispose();
            this.accum = createTexture({ width: size[0], height: size[1], format: "rgba32float", usage: TextureUsage.Storage, name: "nova reference accumulation" });
            this.accumSize = sizeKey;
            this.lastKey = Number.NaN;
        }
        const lensKey = lens ? [lens.right, lens.up, lens.travel].join("/") : "";
        if (lens && (lensKey !== this.lastLens || !this.lensBuffer)) {
            this.lensBuffer ??= createBuffer({ size: 48, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova cinema camera" });
            this.lensBuffer.write(new Float32Array([...lens.right, ...lens.up, ...lens.travel]));
        }
        if (key !== this.lastKey || lensKey !== this.lastLens) {
            this.lastKey = key;
            this.lastLens = lensKey;
            this.samples = 0;
        }
        if (this.spp > 0 && this.samples >= this.spp) {
            holdExit(false);
            return;
        }
        let n = this.samplesPerFrame > 0 ? this.samplesPerFrame : this.adaptiveSamples(frameIndex);
        if (this.spp > 0) n = Math.min(n, this.spp - this.samples);
        n = Math.max(1, n);
        pipeline.dispatchThreads({
            frame: inputs.frame, instances: inputs.instances, materials: inputs.materials, lights: inputs.lights, env: inputs.env, dfg: inputs.dfg,
            linearClamp: inputs.linearClamp, accum: this.accum.uav, output: output.uav, tlas: accel.tlas, size,
            firstSample: this.samples, sampleCount: n, sampleOffset: this.sampleOffset, maxBounces: this.maxBounces, maxRadiance: this.maxRadiance,
            ...(lens ? { cinemaLens: this.lensBuffer! } : {}),
        }, [size[0], size[1]]);
        this.samples += n;
        if (this.spp > 0) holdExit(true);
    }

    private adaptiveSamples(frameIndex: number): number {
        const budget = this.spp > 0 ? 150 : 12;
        if (frameIndex % 2 === 0) {
            const t = nativeService("gpu.timing", {});
            const frame = t.frame as number, ms = t.gpuMs as number;
            if (ms > 0 && frame !== this.lastTimingFrame) {
                this.lastTimingFrame = frame;
                this.gpuEma = this.gpuEma === 0 ? ms : this.gpuEma * 0.5 + ms * 0.5;
                const ratio = Math.min(2, Math.max(0.5, budget / this.gpuEma));
                this.spf = Math.min(4096, Math.max(1, Math.round(this.spf * ratio)));
            }
        }
        return this.spf;
    }

    dispose(): void {
        this.accum?.dispose();
        this.accum = null;
        this.lensBuffer?.dispose();
        this.lensBuffer = null;
        holdExit(false);
    }
}
