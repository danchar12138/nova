// The reference path tracer driver (PLAN 4.9, P7): builds the acceleration structures of the scene and accumulates samples with
// lib/shaders/nova/pathtrace.slang. Public API of nova: `renderer.mode = "reference"` selects it, `renderer.reference` configures it.
import { holdExit, renderConfig } from "../app";
import {
    BufferUsage, ComputePipeline, GpuAccelStruct, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createComputePipeline, createTexture,
    nativeService, rayTracingSupported,
} from "../gpu";
import type { GpuGeometry } from "./gpuscene";
import { INSTANCE_FLOATS } from "./gpuscene";
import { NovaError } from "../errors";

/** What the tracer needs to know about the packed instances of the raster renderer (one entry per mesh; instanced meshes span `count` records). */
export interface ReferenceMesh {
    start: number;
    count: number;
    geo: GpuGeometry;
    /** False for alpha tested and transparent materials: their triangles are decided per ray (any hit). */
    opaque: boolean;
}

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

/** Settings and state of the reference path tracer (`renderer.reference`). */
export class ReferenceTracer {
    /** Samples per pixel to converge to (the engine's `spp=` option; 0 = accumulate for as long as the camera and scene stand still). */
    spp = renderConfig.spp;
    /** Samples per pixel added per frame; 0 adapts it to the GPU time (about 12 ms per frame interactively, 150 ms when `spp` is set). */
    samplesPerFrame = renderConfig.spf;
    /** Longest path: number of bounces after the camera ray. */
    maxBounces = 8;
    /** Fireflies: luminance (after exposure, 1.0 = diffuse white) a single sample is clamped to; 0 = no clamp. */
    maxRadiance = 32;
    /** Samples per pixel accumulated for the current view. */
    samples = 0;
    /** Number of meshes left out because they cannot be traced (GPU deformed meshes). */
    skipped = 0;

    private pipeline: ComputePipeline | null = null;
    private accum: GpuTexture | null = null;
    private accumSize = "";
    private tlas: GpuAccelStruct | null = null;
    private readonly blas = new Map<GpuGeometry, GpuAccelStruct>();
    private builtVersion = -1;
    private lastKey = Number.NaN;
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
     * accumulation. `version` changes whenever the instance transforms or the set of meshes changed (the TLAS is rebuilt).
     */
    render(
        meshes: readonly ReferenceMesh[], store: Float32Array, total: number, version: number, key: number, inputs: ReferenceInputs, output: GpuTexture,
        size: [number, number], frameIndex: number,
    ): void {
        if (!ReferenceTracer.supported) {
            throw new NovaError("NV-RENDER-0001", "renderer.mode = \"reference\" needs a GPU with DXR 1.1 ray queries; this one has none (use mode=raster)");
        }
        this.pipeline ??= createComputePipeline({ file: "nova/pathtrace.slang", entry: "main", name: "nova path tracer" });
        const sizeKey = `${size[0]}x${size[1]}`;
        if (!this.accum || this.accumSize !== sizeKey) {
            this.accum?.dispose();
            this.accum = createTexture({ width: size[0], height: size[1], format: "rgba32float", usage: TextureUsage.Storage, name: "nova reference accumulation" });
            this.accumSize = sizeKey;
            this.lastKey = Number.NaN;
        }
        if (version !== this.builtVersion || !this.tlas) {
            this.rebuild(meshes, store, total);
            this.builtVersion = version;
        }
        if (key !== this.lastKey) {
            this.lastKey = key;
            this.samples = 0;
        }
        if (this.spp > 0 && this.samples >= this.spp) {
            holdExit(false);
            return;
        }
        if (this.spp > 0) holdExit(true);

        let n = this.samplesPerFrame > 0 ? this.samplesPerFrame : this.adaptiveSamples(frameIndex);
        if (this.spp > 0) n = Math.min(n, this.spp - this.samples);
        n = Math.max(1, n);
        this.pipeline.dispatchThreads({
            frame: inputs.frame, instances: inputs.instances, materials: inputs.materials, lights: inputs.lights, env: inputs.env, dfg: inputs.dfg,
            linearClamp: inputs.linearClamp, accum: this.accum.uav, output: output.uav, tlas: this.tlas!, size,
            firstSample: this.samples, sampleCount: n, maxBounces: this.maxBounces, maxRadiance: this.maxRadiance,
        }, [size[0], size[1]]);
        this.samples += n;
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

    private rebuild(meshes: readonly ReferenceMesh[], store: Float32Array, total: number): void {
        const used = new Set<GpuGeometry>();
        const instances: Array<{ blas: GpuAccelStruct; transform: Float32Array; id: number; flags: number }> = [];
        this.skipped = 0;
        for (const mesh of meshes) {
            const geo = mesh.geo;
            if (!(geo.vertices.usage & BufferUsage.AccelInput) || !(geo.indices.usage & BufferUsage.AccelInput)) {
                this.skipped += mesh.count;
                continue;
            }
            let blas = this.blas.get(geo);
            if (!blas) {
                blas = GpuAccelStruct.blas({
                    vertexBuffer: geo.vertices, vertexCount: geo.vertexCount, vertexStride: 64, indexBuffer: geo.indices, indexCount: geo.indexCount,
                    name: "nova blas",
                });
                blas.build();
                this.blas.set(geo, blas);
            }
            used.add(geo);
            const flags = 1 | (mesh.opaque ? 2 : 4);
            for (let i = 0; i < mesh.count; i++) {
                const record = mesh.start + i;
                instances.push({ blas, transform: store.subarray(record * INSTANCE_FLOATS, record * INSTANCE_FLOATS + 16), id: record, flags });
            }
        }
        for (const [geo, blas] of this.blas) {
            if (!used.has(geo)) { blas.dispose(); this.blas.delete(geo); }
        }
        void total;
        if (!this.tlas || this.tlas.maxInstances < instances.length) {
            this.tlas?.dispose();
            this.tlas = GpuAccelStruct.tlas(Math.max(1024, Math.ceil(instances.length * 1.5)), "nova tlas");
        }
        this.tlas.build(instances);
    }

    dispose(): void {
        this.accum?.dispose();
        this.tlas?.dispose();
        for (const b of this.blas.values()) b.dispose();
        this.blas.clear();
        this.accum = null;
        this.tlas = null;
        holdExit(false);
    }
}
