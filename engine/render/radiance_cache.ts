import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
// World-space hashed radiance cache : the path tracer ends its paths in it instead of cutting them off, so the indirect light has no
// bounce limit and costs a handful of rays per pixel. Shaders: shaders/nova/rcache*.slang. The cache is fed by a sparse set of short paths
// (`update`), merged with its history (`resolve`) and read by the path vertices of the resolve pass.
import { renderConfig } from "../app";
import { BufferUsage, ComputePipeline, GpuBuffer, createBuffer, createComputePipeline } from "../gpu";

/**
 * The radiance cache of the path tracer (`renderer.radianceCache`): a hash of voxels, each holding the radiance that arrives at a surface from its
 * hemisphere. Memory is 40 bytes per entry (`capacity` 1M entries = 40 MB). The cache is active in `mode=pt` (paths end in it) and `mode=hybrid` (the diffuse and reflection hits read it instead of the probes), with ray tracing.
 *
 * Hybrid coverage can reuse irradiance for secondary near surfaces after 16 samples when the shading and geometric
 * normals agree (dot > 0.95). Otherwise it traces the bounce. Inside lodDistance, parallel surfaces are separated by
 * plane offset in steps of cellSize / 8. Thinner gaps and coarser levels can still share light. Compare a smaller cellSize or disable the cache to isolate leaks and slow light changes.
 * @example
 * renderer.mode = "pt";
 * renderer.radianceCache.enabled = true;       // default; false shows what a path cut off after `pt.bounces` looks like
 * renderer.radianceCache.cellSize = 0.1;       // finer voxels (meters) near the camera: sharper indirect light, more entries
 */
export class RadianceCache {
    /** Use the cache (`mode=pt` and `mode=hybrid`; nova.json `render.radianceCache`). Check {@link GraphicsSnapshot.radianceCache}. */
    enabled = (renderConfig.extra.radianceCache as boolean | undefined) ?? true;
    /** Entries of the hash, rounded up to a power of two (default 1048576). Changing it re-allocates and clears the cache. */
    capacity = (renderConfig.extra.radianceCacheCapacity as number | undefined) ?? (1 << 20);
    /** Edge of the finest voxel in meters (default 0.2). */
    cellSize = 0.2;
    /** Distance from the camera in meters up to which the finest voxel is used; farther out the voxel doubles with every doubling of the distance (default 12). */
    lodDistance = 12;
    /** One update path per stride x stride pixels (default 4: a sixteenth of the pixels). Large frames use a larger stride so there are never more than `maxPaths` paths. */
    stride = 4;
    /** Upper limit of update paths per frame (default 65536: a sixteenth of 720p; 1440p frames use stride 7). */
    maxPaths = 65536;
    /** Vertices of an update path including the first surface (2..6, default 4); the last one reads the cache. */
    vertices = 4;
    /** Samples after which the running average of a voxel forgets (default 256): lower follows changing light faster, higher is smoother. */
    history = 256;
    /** Frames without an update after which a voxel is dropped (default 120). */
    staleFrames = 120;
    /** Frames of a still view the cache needs before the path tracer's static accumulation starts summing (default 12). */
    warmup = 12;

    private keys: GpuBuffer | null = null;
    private accum: GpuBuffer | null = null;
    private data: GpuBuffer | null = null;
    private age: GpuBuffer | null = null;
    private allocated = 0;
    private needsReset = true;
    private table: GpuBuffer | null = null;
    private touchTablePipeline: ComputePipeline | null = null;
    private touchPipeline: ComputePipeline | null = null;
    private rayVariant = "";
    private updatePipeline: ComputePipeline | null = null;
    private resolvePipeline: ComputePipeline | null = null;

    /** Entries in use by the buffers (the capacity rounded up to a power of two; 0 while the cache is not allocated). */
    get entries(): number { return this.allocated; }

    /** Bytes of GPU memory the cache holds right now. */
    get memoryBytes(): number { return this.allocated * 40; }

    /** @internal Allocates (or re-allocates) the buffers; `live` false allocates a tiny placeholder the shaders can bind while the cache is off. */
    ensure(live: boolean): void {
        const want = live ? 1 << Math.ceil(Math.log2(Math.max(1024, this.capacity))) : 64;
        if (this.keys && this.allocated === want) return;
        for (const b of [this.keys, this.accum, this.data, this.age]) b?.dispose();
        const make = (stride: number, perEntry: number, name: string): GpuBuffer =>
            createBuffer({ size: want * perEntry, stride, usage: BufferUsage.Storage | BufferUsage.CopyDst, name });
        this.keys = make(4, 4, "nova rcache keys");
        this.accum = make(4, 16, "nova rcache accumulator");
        this.data = make(16, 16, "nova rcache radiance");
        this.age = make(4, 4, "nova rcache age");
        this.allocated = want;
        this.needsReset = true;
    }

    /** @internal Heap index of the table the shaders find the cache through (EnvData.rcache). */
    get tableIndex(): number {
        this.table ??= createBuffer({ size: 32, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova rcache table" });
        return this.table.srvIndex;
    }

    /** @internal Every frame of the modes that can use the cache: allocates, publishes the table (capacity 0 while the cache is off) and fences the buffers. */
    prepare(live: boolean): void {
        this.ensure(live);
        this.tableIndex;
        const t = new Uint32Array(8);
        const f = new Float32Array(t.buffer);
        t[0] = this.keys!.uavIndex; t[1] = this.accum!.uavIndex; t[2] = this.data!.uavIndex;
        t[3] = live ? this.allocated : 0;
        f[4] = this.cellSize; f[5] = this.lodDistance;
        this.table!.write(t);
        this.touchTablePipeline ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova rcache table touch" });
        this.touchPipeline ??= createComputePipeline({ file: "nova/rcache_touch.slang", entry: "main", name: "nova rcache touch" });
        this.touchTablePipeline.dispatch({ buffer: this.table! }, [1]);
        this.touchPipeline.dispatch({ keys: this.keys!.uav, data: this.data!.uav }, [1]);
    }

    /** @internal Clears the cache at the next update. */
    reset(): void { this.needsReset = true; }

    /** @internal One frame of the cache: update paths from the camera, then the merge with the history. */
    run(inputs: Record<string, unknown>, size: [number, number], frameCounter: number, rayDefines: readonly string[] = []): void {
        this.ensure(true);
        const variant = rayDefines.join("+");
        if (this.rayVariant !== variant) {
            this.updatePipeline?.dispose(); this.updatePipeline = null;
            this.rayVariant = variant; this.reset();
        }
        this.updatePipeline ??= createComputePipeline({ file: "nova/rcache_update.slang", defines: [...BUILTIN_MATERIAL_DEFINES, ...rayDefines], entry: "main", name: "nova rcache update" });
        this.resolvePipeline ??= createComputePipeline({ file: "nova/rcache_resolve.slang", entry: "main", name: "nova rcache resolve" });
        const resolveParams = { keys: this.keys!.uav, accum: this.accum!.uav, data: this.data!.uav, age: this.age!.uav, capacity: this.allocated, frameCounter, history: this.history, stale: this.staleFrames };
        if (this.needsReset) {
            this.resolvePipeline.dispatchThreads({ ...resolveParams, reset: 1 }, [this.allocated]);
            this.needsReset = false;
        }
        const stride = Math.max(1, Math.floor(this.stride), Math.ceil(Math.sqrt((size[0] * size[1]) / Math.max(1024, this.maxPaths))));
        this.updatePipeline.dispatchThreads({
            ...inputs, rcKeys: this.keys!.uav, rcAccum: this.accum!.uav, rcData: this.data!.uav, rcCapacity: this.allocated, rcCell: this.cellSize, rcLod: this.lodDistance,
            size, stride, maxVertices: Math.max(2, Math.min(6, Math.floor(this.vertices))), frameCounter,
        }, [Math.ceil(size[0] / stride), Math.ceil(size[1] / stride)]);
        this.resolvePipeline.dispatchThreads({ ...resolveParams, reset: 0 }, [this.allocated]);
        this.touchPipeline!.dispatch({ keys: this.keys!.uav, data: this.data!.uav }, [1]);
    }

    /** @internal Released by the owning Renderer. */
    dispose(): void {
        for (const b of [this.keys, this.accum, this.data, this.age]) b?.dispose();
        this.keys = this.accum = this.data = this.age = null;
        this.table?.dispose();
        this.table = null;
        for (const pl of [this.updatePipeline, this.resolvePipeline, this.touchPipeline, this.touchTablePipeline]) pl?.dispose();
        this.updatePipeline = this.resolvePipeline = this.touchPipeline = this.touchTablePipeline = null;
        this.allocated = 0;
        this.needsReset = true;
    }
}
