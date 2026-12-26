// Ordered PostEffect stacks run per projection (sampleEffects), on the resolved scene (effects),
// and at output resolution (post). See Renderer for scheduling and per-projection cost.
import {
    GpuBuffer, GpuTexture, TextureUsage, copyTexture, createComputePipeline, createTexture, type ComputePipeline, type GpuAccelStruct, type GpuSampler,
} from "../gpu";
import type { TemporalInputs } from "./temporal";

/** What an effect can read besides its input image. */
export interface PostContext {
    /** Size of the images the stack works on, pixels. */
    readonly width: number;
    readonly height: number;
    /** Size of the render targets (depth, motion vectors) the scene was drawn at; differs from width x height when upscaling. */
    readonly renderWidth: number;
    readonly renderHeight: number;
    readonly frame: number;
    /** In {@link Renderer.sampleEffects} and spatial effects before transparency. Projection index (zero based), count and shift
     * (+right,+down). Depth, motion and FrameData belong to this projection. After averaging, spatial
     * color is integrated while depth and motion represent the last projection. Do not retain borrowed
     * textures or buffers past apply. Use index and frame separately for per-projection histories. */
    readonly sample?: { readonly index: number; readonly count: number; readonly shiftPx: readonly [number, number] };
    /** Seconds since the start, and the duration of the last frame. */
    readonly time: number;
    readonly deltaTime: number;
    /** `FrameData` of this frame (camera matrices, sun, exposure): lib/shaders/nova/common.slang. */
    readonly frameBuffer: GpuBuffer;
    /** Environment description of this frame (`EnvData`: lib/shaders/nova/envlight.slang): sky lighting and scene resources. */
    readonly env: GpuBuffer;
    /** Reversed z of depth-writing surfaces at render size. Spatial averages retain the last projection.
     * For depth aligned with each color input use {@link Renderer.sampleEffects}. */
    readonly depth: GpuTexture;
    /** Previous point depth and shift when retained by {@link Renderer.taaDepthRejection}.
     * Borrow only during apply. Use with matching color history in {@link TemporalResolve.dispatch}.
     * Independent effects must still handle their own cuts, exposure and history validity. */
    readonly depthHistory?: TemporalInputs["depthHistory"];
    /** Motion vectors (运动矢量) in UV units at render size. Previous UV = current UV + motion. Spatial averages retain
     * the last projection's motion. Use {@link Renderer.sampleEffects} to access each projection. */
    readonly motion: GpuTexture;
    /** Borrowed auto exposure float4 when FrameData.environment.z is set. In effects, x is current and w previous.
     * After metering (post), w is current and x is next. Multiply by FrameData.environment.w for total exposure. */
    readonly exposure: GpuBuffer;
    /** Camera focal scale (projection elements [0] and [5]) and whether it is a perspective camera. */
    readonly focal: readonly [number, number];
    readonly perspective: boolean;
    /** Camera settings of the physical camera model (focus, aperture, shutter), see Renderer.camera. */
    readonly camera: PhysicalCameraSettings;
    /** A scratch HDR texture of the stack's size (rgba16float, Storage and Sampled); return it with {@link release} when no longer needed. */
    acquire(width?: number, height?: number): GpuTexture;
    release(texture: GpuTexture): void;
    /** Axial distance in metres (深度，沿相机轴的线性距离), r32float at render size, zero where depth is clear.
     * Computed on demand. For depth-dependent edges under spatial sampling use {@link Renderer.sampleEffects}.
     * In a regular post pass only the last projection remains. */
    linearDepth(): GpuTexture;
    /**
     * Ray query resources for this scene, or null if this renderer cannot trace geometry. Requests a TLAS only for effects that use it.
     * Bind `tlas`, `instances` and `materials` to shaders that use `nova.rtscene` to query visibility.
     * For `shadeAt`, include `...(rays.rayDefines ?? [])` alongside BUILTIN_MATERIAL_DEFINES in the pipeline and its cache key.
     * When supplied, `dfg` and `linearClamp` provide the renderer's BRDF integration table for shading ray hits.
     * `shadow` holds the sun cascade data. `rayTracedSun` selects ray visibility, `pathTraced` selects path-tracer direct lighting.
     */
    rayScene?(): { readonly rayDefines?: readonly string[]; readonly tlas: GpuAccelStruct; readonly instances: GpuBuffer; readonly materials: GpuBuffer; readonly dfg?: GpuTexture; readonly linearClamp?: GpuSampler; readonly shadow?: GpuBuffer; readonly rayTracedSun?: boolean; readonly pathTraced?: boolean } | null;
}

/** Physical camera: exposure, depth of field and motion blur follow from real lens and sensor numbers. */
export interface PhysicalCameraSettings {
    /** Focal length in millimeters. */
    focalLength: number;
    /** Aperture as f-number (f/2.8 = 2.8). */
    aperture: number;
    /** Shutter time in seconds. */
    shutter: number;
    /** Sensor sensitivity (ISO). */
    iso: number;
    /** Lens focus distance (镜头对焦距离) in meters. Objects on this plane stay sharp in {@link DepthOfField}. */
    focusDistance: number;
    /** Sensor width in millimeters (36 = full frame). */
    sensorWidth: number;
}

/**
 * One post processing pass. Implement {@link apply}: read `input`, write a texture and return it. Effects must be cheap when disabled
 * (the stack skips them) and own their GPU objects (create lazily, free in {@link dispose}).
 */
export abstract class PostEffect {
    /** Name used to find the effect in its stack (unique per stack). */
    abstract readonly name: string;
    /** Turned off effects are skipped without cost. */
    enabled = true;
    /**
     * Runs the effect on `input` and returns the image to continue with: a texture from `ctx.acquire()` (the stack recycles it) or `input`
     * itself when nothing changed. Never write into `input`.
     */
    abstract apply(ctx: PostContext, input: GpuTexture): GpuTexture;
    /** For subsequent projections of the same frame, reuse work done by apply on projection zero.
     * Required for custom effects placed before fog or aerial perspective when spatially sampling
     * transparent geometry. For a stateless effect, delegate to apply. In {@link Renderer.sampleEffects}
     * the default is to call apply for every projection. See {@link PostContext.sample}. */
    applyAdditionalSample?(ctx: PostContext, input: GpuTexture): GpuTexture;
    /** Frees GPU objects. */
    dispose(): void {}
}

/**
 * An ordered list of effects.
 *
 * @example
 * renderer.post.get("bloom");        // the effects of `renderer.post` in execution order are renderer.post.effects
 * renderer.post.remove("vignette");
 */
export class PostStack {
    private readonly list: PostEffect[] = [];

    /** The effects in execution order. */
    get effects(): readonly PostEffect[] {
        return this.list;
    }

    /** Appends an effect, or inserts it before the effect named `before`. */
    add<T extends PostEffect>(effect: T, before?: string): T {
        if (this.get(effect.name)) throw new Error(`post effect '${effect.name}' is already in the stack; remove or replace it first`);
        const index = before === undefined ? -1 : this.list.findIndex((e) => e.name === before);
        if (index < 0) this.list.push(effect); else this.list.splice(index, 0, effect);
        return effect;
    }

    /** The effect called `name`, or undefined. */
    get<T extends PostEffect = PostEffect>(name: string): T | undefined {
        return this.list.find((e) => e.name === name) as T | undefined;
    }

    /** Removes (and disposes) the effect called `name`; returns whether it existed. */
    remove(name: string): boolean {
        const index = this.list.findIndex((e) => e.name === name);
        if (index < 0) return false;
        this.list[index]!.dispose();
        this.list.splice(index, 1);
        return true;
    }

    /** Puts `effect` in the place of the effect called `name` (which is disposed); appends it when there is none. */
    replace<T extends PostEffect>(name: string, effect: T): T {
        const index = this.list.findIndex((e) => e.name === name);
        if (index < 0) { this.list.push(effect); return effect; }
        this.list[index]!.dispose();
        this.list[index] = effect;
        return effect;
    }

    /**
     * Runs every enabled effect in order and returns the final image (`input` when there was nothing to do). With `filter`, only the effects it
     * accepts run (the renderer runs the fog part of the stack before blended objects and the rest after them).
     */
    run(ctx: PostContext, input: GpuTexture, filter?: (effect: PostEffect) => boolean): GpuTexture {
        let current = input;
        for (const effect of this.list) {
            if (!effect.enabled || (filter && !filter(effect))) continue;
            const next = ctx.sample?.index && effect.applyAdditionalSample
                ? effect.applyAdditionalSample(ctx, current) : effect.apply(ctx, current);
            if (next !== current && current !== input) ctx.release(current);
            current = next;
        }
        return current;
    }

    dispose(): void {
        for (const e of this.list) e.dispose();
        this.list.length = 0;
    }
}

/**
 * Pool of scratch textures and the per-frame helper textures of a stack.
 *
 * @example
 * const pool = new PostResources();
 * const scratch = pool.acquire(1280, 720);   // rgba16float, recycled
 * pool.release(scratch);
 */
export class PostResources {
    private readonly free: GpuTexture[] = [];
    private readonly all: GpuTexture[] = [];
    private depthPipeline: ComputePipeline | null = null;
    private linear: GpuTexture | null = null;
    private linearFrame = -1;

    acquire(width: number, height: number): GpuTexture {
        const i = this.free.findIndex((t) => t.width === width && t.height === height);
        if (i >= 0) return this.free.splice(i, 1)[0]!;
        const t = createTexture({ width, height, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova post scratch" });
        this.all.push(t);
        return t;
    }

    release(texture: GpuTexture): void {
        if (this.all.includes(texture) && !this.free.includes(texture)) this.free.push(texture);
    }

    /** @internal Record this fixed pipeline for runtime toggles without allocating frame images. */
    prepareLinearDepth(): void {
        this.depthPipeline ??= createComputePipeline({ file: "nova/gtao_depth.slang", entry: "main", name: "nova linear depth" });
    }

    linearDepth(frame: number, depth: GpuTexture, frameBuffer: GpuBuffer, width: number, height: number): GpuTexture {
        if (!this.linear || this.linear.width !== width || this.linear.height !== height) {
            this.linear?.dispose();
            this.linear = createTexture({ width, height, format: "r32float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova linear depth" });
            this.linearFrame = -1;
        }
        if (this.linearFrame !== frame) {
            this.prepareLinearDepth();
            this.depthPipeline!.dispatchThreads({ frame: frameBuffer, depth, output: this.linear.uav, size: [width, height] }, [width, height]);
            this.linearFrame = frame;
        }
        return this.linear;
    }

    /** Copies `src` into `dst` (same size and format). */
    copy(src: GpuTexture, dst: GpuTexture): void {
        copyTexture(src, dst);
    }

    dispose(): void {
        for (const t of this.all) t.dispose();
        this.depthPipeline?.dispose(); this.depthPipeline = null;
        this.all.length = 0;
        this.free.length = 0;
        this.linear?.dispose();
        this.linear = null;
    }
}
