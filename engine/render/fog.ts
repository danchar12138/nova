// Volumetric fog: a froxel volume (160 x 90 x 64 cells in the camera frustum, exponential depth slices) holds the density of a
// global exponential height fog plus local fog volumes and the light that medium scatters toward the camera: the sun through its cascaded
// shadow maps (light shafts), the sky, and the point and spot lights. The volume is jittered and blended with the reprojected previous frame,
// integrated front to back, and applied to the scene in `renderer.effects` (after the aerial perspective). `renderer.fog` configures it;
// it is off by default. Shaders: nova/fogdata (layout), fog_inject, fog_integrate, fog_apply.
import {
    BufferUsage, ComputePipeline, GpuAccelStruct, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
    rayTracingSupported,
} from "../gpu";
import { NovaError } from "../errors";
import { PostEffect, type PostContext } from "./post";
import { FOG_VOLUME_FLOATS as VOLUME_FLOATS, FogStorage, type FogDensityGrid, checkHeightFog, packFogVolume } from "./fogpack";
import { checkFogRange, FogPasses, type FogGrid } from "./fog-passes";
import { FRAME_DATA_FLOATS, LIGHT_FLOATS, INSTANCE_FLOATS, MATERIAL_FLOATS } from "./gpuscene";
import { ENV_DATA_BYTES } from "./environment";
import { SHADOW_DATA_FLOATS } from "./shadows";

/** Minimum view data for grid injection. No post stack or depth target required. */
export type FogView = Pick<PostContext, "frame" | "frameBuffer" | "perspective" | "focal">;

const PARAM_FLOATS = 32;

function sampleCount(name: string, value: number): number {
    if (!Number.isInteger(value) || value < 1 || value > 8388608) {
        throw new NovaError("NV-RENDER-0001", `fog.${name} requires an integer in 1..8388608`);
    }
    return value;
}

/**
 * Largest number of local fog volumes.
 *
 * @example
 * if (volumes.length < MAX_FOG_VOLUMES) renderer.fog.add(volume);
 */
export const MAX_FOG_VOLUMES = 64;

/** Options of a {@link FogVolume}. */
export interface FogVolumeOptions {
    /** "box" or "ellipsoid". Default "box". */
    shape?: "box" | "ellipsoid";
    /** Center in world space, meters. Default (0, 0, 0). */
    position?: [number, number, number];
    /** Full extents along the volume's own x, y, z axes, meters. Default (4, 4, 4). */
    size?: [number, number, number];
    /** Rotation around the world's +Y axis, radians. Default 0. */
    rotationY?: number;
    /** Extinction added inside the volume, 1/m (0.05 is a light haze, 0.5 is thick smoke). Default 0.1. */
    density?: number;
    /** Scattering color (albedo) of the volume, linear RGB 0..1. Default white. */
    color?: [number, number, number];
    /** Width of the soft border as a fraction of the half extent (0 = hard edge, 1 = the density fades from the center). Default 0.3. */
    edge?: number;
    /** Optional relative extinction, multiplied by the shape and edge profile. */
    grid?: FogDensityGrid | null;
}

/**
 * A local region of fog: a box or an ellipsoid that adds density and color to the volumetric fog. Add it with `renderer.fog.add(volume)`;
 * every field can be changed afterwards (fog banks that drift or pulse).
 *
 * @effect 将雾限制在局部区域，调整浓度和边界过渡。Add a patch of dense fog inside a box or ellipsoid with a soft boundary.
 * @example
 * const smoke = new FogVolume({ shape: "ellipsoid", position: [0, 1.5, -4], size: [6, 3, 6], density: 0.3, color: [0.8, 0.85, 1] });
 * renderer.fog.add(smoke);
 * smoke.density = 0.5;   // thicker
 */
export class FogVolume {
    /** "box" or "ellipsoid". */
    shape: "box" | "ellipsoid";
    /** Center in world space, meters. */
    position: [number, number, number];
    /** Full extents along the volume's own axes, meters. */
    size: [number, number, number];
    /** Rotation around +Y, radians. */
    rotationY: number;
    /** Extinction added inside the volume, 1/m. */
    density: number;
    /** Scattering color (albedo), linear RGB. */
    color: [number, number, number];
    /** Width of the soft border as a fraction of the half extent (0 to 1). */
    edge: number;
    /** Project-owned density snapshot. Null means uniform density inside the edge profile. */
    grid: FogDensityGrid | null;
    /** Turned off volumes add nothing. */
    enabled = true;

    constructor(options: FogVolumeOptions = {}) {
        this.shape = options.shape ?? "box";
        this.position = options.position ? [...options.position] : [0, 0, 0];
        this.size = options.size ? [...options.size] : [4, 4, 4];
        this.rotationY = options.rotationY ?? 0;
        this.density = options.density ?? 0.1;
        this.color = options.color ? [...options.color] : [1, 1, 1];
        this.edge = options.edge ?? 0.3;
        this.grid = options.grid ?? null;
    }
}

/** Halton low-discrepancy value of `index` in `base`. */
function halton(index: number, base: number): number {
    let f = 1, r = 0;
    while (index > 0) { f /= base; r += f * (index % base); index = Math.floor(index / base); }
    return r;
}

/** GPU buffers of the scene the fog lights itself with (set by the renderer every frame). */
export interface FogInputs {
    /** Cascaded shadow map data (ShadowData). */
    shadow: GpuBuffer;
    /** Local lights (LightData). */
    lights: GpuBuffer;
    /** Environment description (EnvData): the sky ambient light and the clustered light lists. */
    env: GpuBuffer;
    /** Scene instances and materials (the ray queries evaluate alpha tested casters). */
    instances?: GpuBuffer;
    materials?: GpuBuffer;
    linearClamp?: GpuSampler;
    /** The ray tracing structure of this frame, required for all ray-query modes, including an empty scene. */
    tlas: GpuAccelStruct | null;
    /** Whether the sun's shadows are ray traced this frame (the sun casts shadows and `renderer.rayTracedShadows` is on). */
    rtSun: boolean;
    /** Revision of the unjittered view, geometry and illumination. Omit to avoid reusing an unverified pixel history. */
    viewRevision?: number;
    /** Unjittered NDC offset added before dividing by focal scale, orthographic depth span and near plane (m).
     * Omit only for centered perspective cameras.
     * @example
     * fog.bind({ ...inputs, projection: [-e[12], -e[13], far - near, near] }); // orthographic projection elements
     */
    projection?: readonly [number, number, number, number];
}

/**
 * Volumetric fog and light shafts (体积雾、光柱). Rectangle lights sample a common direction for scattering, extinction and visibility.
 * One draw per froxel and light per frame can show noise, especially with low resolution or little temporal filtering.
 * Isotropic scattering without incident extinction or shadows uses the exact solid angle in the grid.
 * Disabled until `enabled = true`. Densities are extinction per meter, distances are meters, light is in scene units before exposure.
 *
 * @effect 空气中的微粒散射光线，让穿过空间的光束在遮挡处中断。Scattering reveals shafts of light through haze and shadow.
 * @example
 * const fog = renderer.fog;
 * fog.enabled = true;
 * fog.density = 0.03;          // 1/m at the base height: about 30 m visibility
 * fog.heightFalloff = 0.15;    // thins out above the ground
 * fog.anisotropy = 0.7;        // light shafts when looking toward the sun
 * fog.add(new FogVolume({ position: [0, 1, -5], size: [8, 2, 8], density: 0.3 }));
 */
export class VolumetricFog extends PostEffect {
    readonly name = "fog";
    /** Extinction of the global fog at `baseHeight`, 1/m (0.02 means a visibility of about 50 m). */
    density = 0.02;
    /** How fast the global fog thins out above `baseHeight`, 1/m: the density falls by e every 1 / heightFalloff meters. */
    heightFalloff = 0.1;
    /** Height below which the global fog has its full density, meters. */
    baseHeight = 0;
    /** Scattering albedo of the global fog (linear RGB 0..1; 1 = no absorption). */
    albedo: [number, number, number] = [1, 1, 1];
    /** Anisotropy g of the phase function (clamped to -0.99..0.99): 0 scatters evenly, 0.7 scatters mostly forward, toward the viewer when facing the light. */
    anisotropy = 0.6;
    /** Multiplier of the sun's scattered light (the shafts). */
    sunScale = 1;
    /** Multiplier of the sky ambient light the fog scatters. */
    ambientScale = 1;
    /** Start of view integration for both grid and reference, in axial meters. Positive, less than far. */
    near = 0.3;
    /** Distance of the farthest froxel slice, meters; beyond it the fog keeps the value at this distance. */
    far = 160;
    /** Whether the fog covers the sky (the camera looks through the whole volume). */
    coverSky = true;
    /** Weight of the new sample in the temporal filter (0.02 to 1; smaller is smoother and reacts slower). */
    temporalWeight = 0.1;
    /** Froxel grid size (x, y over the screen, z over the depth, x/y 1..2048, z 2..2048); changing it recreates the volume. */
    resolution: [number, number, number] = [160, 90, 64];
    /**
     * Ray traced visibility of the sun in every froxel, over the whole fog distance (not only the cascaded shadow distance); requires DXR.
     * The renderer must enable ray traced shadows and the sun must cast shadows for sun rays to be active. On by default.
     */
    rayTracedSun = true;
    /**
     * Shadows of the local lights that cast shadows (`light.castShadow`) inside the fog: one ray query per light toward its emitter, with soft
     * penumbrae, for every froxel (lights come from the same clustered lists the lighting passes use). Requires DXR; disable explicitly for a map-only project. On by default.
     */
    localShadows = true;
    /**
     * Largest number of shadow rays per froxel and frame (integer 1..8388608, default 4). With more shadow casting lights in a froxel the rays go to lights chosen by their share
     * of the light (unbiased, the temporal filter averages it).
     */
    get localShadowRays(): number { return this.shadowSamples; }
    set localShadowRays(value: number) { this.shadowSamples = sampleCount("localShadowRays", value); }
    private shadowSamples = 4;
    /** Attenuate the sun and the local lights on their way through height fog and local volumes (single scattering with extinction); off = lights ignore the fog on the way in. */
    lightExtinction = true;
    /**
     * Midpoint samples per intersected soft or gridded volume along each incident light segment (integer 1..8388608, default 8).
     * Hard-edged homogeneous regions use the exact intersection length. Does not set the offline path tracer budget.
     * @example
     * renderer.fog.lightExtinction = true;
     * renderer.fog.lightSteps = 16;
     */
    get lightSteps(): number { return this.incidentSamples; }
    set lightSteps(value: number) { this.incidentSamples = sampleCount("lightSteps", value); }
    private incidentSamples = 8;
    /**
     * Static diagnostic: replaces the froxel volume by a brute force march per pixel with sampled ray traced visibility for every sample, averaged
     * over the frames of a static camera (`referenceSteps` samples per pixel and frame). Needs ray queries.
     * Samples every shadow caster independently of the grid's localShadows, localShadowRays and rayTracedSun options.
     */
    reference = false;
    /** Samples per pixel and frame of the per-pixel march (integer 1..8388608, default 48). */
    get referenceSteps(): number { return this.marchSamples; }
    set referenceSteps(value: number) { this.marchSamples = sampleCount("referenceSteps", value); }
    private marchSamples = 48;
    private readonly list: FogVolume[] = [];
    private readonly params: GpuBuffer;
    private readonly storage = new FogStorage();
    private readonly paramStore = new Float32Array(PARAM_FLOATS);
    private readonly volumeStore = new Float32Array(VOLUME_FLOATS * MAX_FOG_VOLUMES);
    private readonly sampler: GpuSampler;
    private readonly pipelines = new Map<string, ComputePipeline>();
    private readonly passes = new FogPasses();
    private volumes: GpuTexture[] = [];
    private integrated: FogGrid | null = null;
    private current = 0;
    private sizeKey = "";
    private lastFrame = -10;
    private lastRange = "";
    private inputs: FogInputs | null = null;
    private accum: GpuTexture | null = null;
    private referenceCount = 0;
    private referenceKey = "";
    private referenceFrame = -10;

    constructor() {
        super();
        this.enabled = false;
        this.params = createBuffer({ size: PARAM_FLOATS * 4, stride: PARAM_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova fog params" });
        this.sampler = createSampler({ filter: "linear", address: "clamp", name: "nova fog sampler" });
    }

    /**
     * Frames in the most recent per-pixel march average, zero after reset. Not the offline path tracer's sample count.
     * @example
     * renderer.fog.reference = renderer.fog.enabled = true;
     * renderer.render(scene, camera);
     * console.log(renderer.fog.referenceFrames);
     */
    get referenceFrames(): number { return this.referenceCount; }

    /** Current-frame blend weight sent to the last grid injection. Null after reset or a reference march.
     * A value below 1 permits history only for voxels with valid reprojection.
     * @example console.log(renderer.fog.currentWeight);
     */
    get currentWeight(): number | null { return this.lastFrame < 0 ? null : this.paramStore[15]!; }

    /** The local fog volumes. */
    get fogVolumes(): readonly FogVolume[] {
        return this.list;
    }

    /**
     * Adds a local fog volume (at most {@link MAX_FOG_VOLUMES}).
     *
     * @example
     * renderer.fog.add(new FogVolume({ position: [0, 0.5, 0], size: [10, 1, 10], density: 0.2 }));
     */
    add(volume: FogVolume): FogVolume {
        if (this.list.length >= MAX_FOG_VOLUMES) throw new Error(`the fog holds at most ${MAX_FOG_VOLUMES} volumes`);
        if (!this.list.includes(volume)) this.list.push(volume);
        return volume;
    }

    /** Removes a fog volume; returns whether it was in the fog. */
    remove(volume: FogVolume): boolean {
        const i = this.list.indexOf(volume);
        if (i < 0) return false;
        this.list.splice(i, 1);
        return true;
    }

    /** Removes all local fog volumes. */
    clear(): void {
        this.list.length = 0;
    }

    /** Gives the fog the scene buffers it needs for lighting (the renderer does this every frame). */
    bind(inputs: FogInputs): void {
        this.inputs = inputs;
    }

    /**
     * The integrated volume and its depth range of the last frame this fog ran, for the forward pass (it fogs blended surfaces itself at their
     * own depth). Null while the fog is off or has not run yet.
     */
    hazeSource(): { volume: GpuTexture; near: number; far: number; slices: number } | null {
        if (!this.enabled || this.reference || !this.integrated || this.lastFrame < 0) return null;
        return { ...this.integrated, slices: this.integrated.volume.depth };
    }

    /** Drops the temporal history (the next frame starts from the new sample alone) and restarts the per-pixel average. */
    reset(): void {
        this.lastFrame = -10;
        this.integrated = null;
        this.referenceCount = 0;
    }

    /** Whether this frame can trace rays for the fog (the renderer builds the acceleration structure for it). */
    get wantsRays(): boolean {
        const requested = this.enabled && (this.reference || this.rayTracedSun || this.localShadows);
        if (requested && !rayTracingSupported()) {
            throw new NovaError("NV-RENDER-0006", "fog.reference, fog.rayTracedSun and fog.localShadows require ray queries; disable explicitly for map-only fog");
        }
        return requested;
    }

    private ensure(): boolean {
        const [x, y, z] = this.resolution;
        if (this.resolution.length !== 3 || z < 2 || !this.resolution.every(n => Number.isInteger(n) && n >= 1 && n <= 2048)) {
            throw new NovaError("NV-RENDER-0001", "fog.resolution requires integer x/y in 1..2048 and z in 2..2048 for a 3D volume");
        }
        const key = `${x}x${y}x${z}`;
        if (key === this.sizeKey) return false;
        this.freeTextures();
        this.reset();
        const usage = TextureUsage.Storage | TextureUsage.Sampled;
        for (let i = 0; i < 2; i++) {
            this.volumes.push(createTexture({ width: x, height: y, depth: z, format: "rgba16float", usage, name: `nova fog volume ${i}` }));
        }
        this.sizeKey = key;
        return true;
    }

    private freeTextures(): void {
        for (const t of this.volumes) t.dispose();
        this.volumes = [];
        this.integrated = null;
        this.sizeKey = "";
    }

    private packVolumes() {
        const active = this.list.filter(v => v.enabled && v.density > 0);
        for (const [i, v] of active.entries()) packFogVolume(v, this.volumeStore, i * VOLUME_FLOATS);
        const local = this.lightExtinction && active.length > 0;
        return { ...this.storage.upload(this.volumeStore, active, 0), count: active.length, local };
    }

    private pipeline(name: "fog_reference" | "fog_inject", perspective: boolean, rt = false, gridded = false, local = false): ComputePipeline {
        const defines = [...(rt ? ["NOVA_RT"] : []), ...(gridded ? ["NOVA_FOG_GRID"] : [])];
        if (!perspective) defines.push("NOVA_FOG_ORTHOGRAPHIC");
        if (local) defines.push("NOVA_FOG_LOCAL_EXTINCTION");
        const key = [name, ...defines].join("+");
        let pipeline = this.pipelines.get(key);
        if (!pipeline) {
            pipeline = createComputePipeline({ file: `nova/${name}.slang`, entry: "main", name: `nova ${key}`, defines });
            this.pipelines.set(key, pipeline);
        }
        return pipeline;
    }

    private historyKey(ctx: FogView, near: number, far: number, volumes: string): string {
        return [near, far, ctx.focal, ctx.perspective, this.inputs!.projection, this.inputs!.rtSun,
            this.density, this.heightFalloff, this.baseHeight, this.anisotropy, this.sunScale, this.ambientScale, this.albedo,
            volumes, this.lightExtinction, this.lightSteps].join(",");
    }

    private checkInputs(ctx: FogView): void {
        if (!this.inputs || (!ctx.perspective && !this.inputs.projection)) {
            throw new NovaError("NV-RENDER-0001", "fog requires bound scene inputs and orthographic projection data for a parallel view");
        }
        const { projection, lights, env, shadow, tlas, instances, materials, linearClamp } = this.inputs;
        checkHeightFog(this);
        checkFogRange(this.near, this.far, { focal: ctx.focal, perspective: ctx.perspective, projection });
        const invalid = (b: GpuBuffer | undefined, bytes: number) => !b || b.disposed || b.stride !== bytes || !(b.usage & BufferUsage.Storage);
        if (!Number.isSafeInteger(ctx.frame) || ctx.frame < 0 || invalid(ctx.frameBuffer, FRAME_DATA_FLOATS * 4) ||
            invalid(lights, LIGHT_FLOATS * 4) || invalid(env, ENV_DATA_BYTES) || invalid(shadow, SHADOW_DATA_FLOATS * 4))
            throw new NovaError("NV-RENDER-0001", "fog requires a nonnegative frame and live FrameData, LightData, EnvData and ShadowData tables");
        if (this.reference || this.rayTracedSun || this.localShadows) {
            if (!rayTracingSupported()) throw new NovaError("NV-RENDER-0006", "requested fog ray queries are unsupported");
            if (!tlas || tlas.disposed || invalid(instances, INSTANCE_FLOATS * 4) || invalid(materials, MATERIAL_FLOATS * 4) || !linearClamp || linearClamp.disposed)
                throw new NovaError("NV-RENDER-0001", "requested fog ray queries require a TLAS, instances, materials and linearClamp even for an empty scene");
        }
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (this.reference) {
            this.checkInputs(ctx);
            this.lastFrame = -10;
            return this.applyReference(ctx, input);
        }
        this.buildVolume(ctx);
        return this.composite(ctx, input);
    }

    /** Inject lighting and integrate once for the current view, without a full-screen composite.
     * Pass a RenderFrame result directly, supply scene tables separately, or call {@link VolumetricFog.bind} first. Read {@link VolumetricFog.hazeSource} in custom shading
     * or reuse through {@link VolumetricFog.applyAdditionalSample}. Reference mode has no grid. */
    buildVolume(ctx: FogView | (FogView & FogInputs), scene?: FogInputs): FogGrid {
        const medium = this.inject(ctx, scene);
        this.integrated = this.passes.integrate(medium, { focal: ctx.focal, perspective: ctx.perspective, projection: this.inputs!.projection });
        return this.integrated;
    }

    /** Inject and reproject only. Direct calls run even outside an enabled stack. Advances history once.
     * Returns a borrowed grid until the next injection, resize or dispose. Do not write into history.
     * Disable both shadow ray switches explicitly for map-only input. Use FogPasses for independent integration.
     * @example
     * const medium = fog.inject(view);
     * const grid = passes.integrate(medium, view, projectGrid);
     */
    inject(ctx: FogView | (FogView & FogInputs), scene?: FogInputs): FogGrid {
        if (scene) this.bind(scene);
        else if ("lights" in ctx) this.bind(ctx);
        if (this.reference) throw new NovaError("NV-RENDER-0001", "reference fog has no integrated volume");
        this.checkInputs(ctx);
        this.referenceCount = 0;
        const grid = this.resolution;
        const recreated = this.ensure();
        this.integrated = null;
        const volumes = this.packVolumes();
        const { near, far } = this;
        const range = `${this.historyKey(ctx, near, far, volumes.key)},${this.localShadowRays},${this.localShadows},${this.rayTracedSun}`;
        // The history only helps when it is of the previous frame and of the same grid and range (focal changes with the field of view).
        const useHistory = !recreated && this.lastFrame === ctx.frame - 1 && range === this.lastRange;
        const inputs = this.inputs!;
        this.packParams(ctx, volumes.count, grid, near, far, useHistory ? Math.min(1, Math.max(0.02, this.temporalWeight)) : 1, 0, 0);

        const cur = this.volumes[this.current]!, history = this.volumes[1 - this.current]!;
        const rt = this.rayTracedSun || this.localShadows;
        const inject = this.pipeline("fog_inject", ctx.perspective, rt, volumes.gridded, volumes.local);
        inject.dispatchThreads({
            frame: ctx.frameBuffer, fog: this.params, volumes: volumes.data, lights: inputs.lights, shadow: inputs.shadow, env: inputs.env,
            ...(rt ? { instances: inputs.instances!, materials: inputs.materials!, linearClamp: inputs.linearClamp!, tlas: inputs.tlas! } : {}),
            output: cur.uav, history, samp: this.sampler,
        }, grid);
        this.current = 1 - this.current;
        this.lastRange = range;
        this.lastFrame = ctx.frame;
        return { volume: cur, near, far };
    }

    /** Composite another projection of this frame using its own depth and the already integrated volume.
     * Reuses the first projection's lighting. Does not advance the temporal filter. */
    applyAdditionalSample(ctx: PostContext, input: GpuTexture): GpuTexture {
        return this.composite(ctx, input);
    }

    private composite(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (this.lastFrame !== ctx.frame || !this.integrated || this.reference)
            throw new NovaError("NV-RENDER-0001", "fog requires an integrated volume from this frame before additional samples");
        const output = ctx.acquire(input.width, input.height);
        return this.passes.composite(this.integrated, ctx.linearDepth(), input, output, ctx, this.paramStore[18]! > 0);
    }

    private packParams(ctx: FogView, volumeCount: number, grid: readonly [number, number, number], near: number, far: number, weight: number, steps: number, count: number): void {
        const p = this.paramStore;
        const phase = ctx.frame % 16 + 1;
        const tracing = !!this.inputs?.tlas;
        const flags = (tracing && (this.reference || this.rayTracedSun) && this.inputs!.rtSun ? 1 : 0) | (tracing && this.localShadows ? 2 : 0) | (this.lightExtinction ? 4 : 0);
        p.set([this.density, this.heightFalloff, this.baseHeight, Math.max(-0.99, Math.min(0.99, this.anisotropy))], 0);
        p.set([this.albedo[0], this.albedo[1], this.albedo[2], this.ambientScale], 4);
        p.set([near, far, volumeCount, this.sunScale], 8);
        p.set([halton(phase, 2), halton(phase, 3), halton(phase, 5), weight], 12);
        p.set([ctx.focal[0], ctx.focal[1], this.coverSky ? 1 : 0, 0], 16);
        p.set([grid[0], grid[1], grid[2], this.lightSteps], 20);
        p.set([flags, this.localShadowRays, steps, count], 24);
        p.set(this.inputs!.projection ?? [0, 0, 0, 0], 28);
        this.params.write(p);
    }

    /** Diagnostic: a per pixel march with sampled visibility, averaged over frames (see {@link reference}). */
    private applyReference(ctx: PostContext, input: GpuTexture): GpuTexture {
        const inputs = this.inputs!;
        const { near, far } = this;
        const volumes = this.packVolumes();
        const key = `${this.historyKey(ctx, near, far, volumes.key)},${inputs.viewRevision},${this.referenceSteps},${this.coverSky}`;
        if (!this.accum || this.accum.width !== input.width || this.accum.height !== input.height) {
            this.accum?.dispose();
            this.accum = createTexture({ width: input.width, height: input.height, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova fog reference" });
            this.referenceCount = 0;
        }
        if (inputs.viewRevision === undefined || this.referenceFrame !== ctx.frame - 1 || key !== this.referenceKey) {
            this.referenceKey = key;
            this.referenceCount = 0;
        }
        this.packParams(ctx, volumes.count, [1, 1, 1], near, far, 1, this.referenceSteps, this.referenceCount);
        const pipeline = this.pipeline("fog_reference", ctx.perspective, false, volumes.gridded, volumes.local);
        const output = ctx.acquire(input.width, input.height);
        pipeline.dispatchThreads({
            frame: ctx.frameBuffer, fog: this.params, volumes: volumes.data, lights: inputs.lights, env: inputs.env, instances: inputs.instances!,
            materials: inputs.materials!, linearClamp: inputs.linearClamp!, tlas: inputs.tlas!, linearDepth: ctx.linearDepth(), input, output: output.uav,
            accum: this.accum.uav, exposureState: ctx.exposure, size: [input.width, input.height],
        }, [input.width, input.height]);
        this.referenceFrame = ctx.frame;
        this.referenceCount++;
        return output;
    }

    dispose(): void {
        this.freeTextures();
        for (const pipeline of this.pipelines.values()) pipeline.dispose();
        this.pipelines.clear();
        this.passes.dispose();
        this.reset();
        this.accum?.dispose();
        this.params.dispose();
        this.storage.dispose();
        this.sampler.dispose();
    }
}
