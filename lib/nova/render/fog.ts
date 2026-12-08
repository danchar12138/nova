// Volumetric fog (PLAN 12.10, P7): a froxel volume (160 x 90 x 64 cells in the camera frustum, exponential depth slices) holds the density of a
// global exponential height fog plus local fog volumes and the light that medium scatters toward the camera: the sun through its cascaded
// shadow maps (light shafts), the sky, and the point and spot lights. The volume is jittered and blended with the reprojected previous frame,
// integrated front to back, and applied to the scene in `renderer.effects` (after the aerial perspective). `renderer.fog` configures it;
// it is off by default. Shaders: nova/fogdata (layout), fog_inject, fog_integrate, fog_apply.
import {
    BufferUsage, ComputePipeline, GpuAccelStruct, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
    rayTracingSupported,
} from "../gpu";
import { PostEffect, type PostContext } from "./post";

const PARAM_FLOATS = 28;
const VOLUME_FLOATS = 20;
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
}

/**
 * A local region of fog: a box or an ellipsoid that adds density and color to the volumetric fog. Add it with `renderer.fog.add(volume)`;
 * every field can be changed afterwards (fog banks that drift or pulse).
 *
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
    instances: GpuBuffer;
    materials: GpuBuffer;
    linearClamp: GpuSampler;
    /** The ray tracing structure of this frame, null when the scene has none (no DXR 1.1, or nothing traced). */
    tlas: GpuAccelStruct | null;
    /** Whether the sun's shadows are ray traced this frame (the sun casts shadows and `renderer.rayTracedShadows` is on). */
    rtSun: boolean;
}

/**
 * Volumetric fog and light shafts. Disabled until `enabled = true`. Units: densities are extinction per meter, distances are meters, light is
 * in scene units (the sun's illuminance, radiance before exposure).
 *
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
    /** Anisotropy g of the phase function (-1 to 1): 0 scatters evenly, 0.7 scatters mostly forward, toward the viewer when facing the light. */
    anisotropy = 0.6;
    /** Multiplier of the sun's scattered light (the shafts). */
    sunScale = 1;
    /** Multiplier of the sky ambient light the fog scatters. */
    ambientScale = 1;
    /** Distance of the nearest froxel slice, meters. */
    near = 0.3;
    /** Distance of the farthest froxel slice, meters; beyond it the fog keeps the value at this distance. */
    far = 160;
    /** Whether the fog covers the sky (the camera looks through the whole volume). */
    coverSky = true;
    /** Weight of the new sample in the temporal filter (0.05 to 1; smaller is smoother and reacts slower). */
    temporalWeight = 0.1;
    /** Froxel grid size (x, y over the screen, z over the depth); changing it recreates the volume. */
    resolution: [number, number, number] = [160, 90, 64];
    /**
     * Ray traced visibility of the sun in every froxel, over the whole fog distance (not only the cascaded shadow distance); needs ray queries and
     * a sun that casts shadows, otherwise the cascaded shadow maps are used. On by default.
     */
    rayTracedSun = true;
    /**
     * Shadows of the local lights that cast shadows (`light.castShadow`) inside the fog: one ray query per light toward its emitter, with soft
     * penumbrae, for every froxel (lights come from the same clustered lists the lighting passes use). Needs ray queries; without them the lights
     * shine through everything, as before. On by default.
     */
    localShadows = true;
    /**
     * Largest number of shadow rays per froxel and frame. With more shadow casting lights in a froxel the rays go to lights chosen by their share
     * of the light (unbiased, the temporal filter averages it).
     */
    localShadowRays = 4;
    /** Attenuate the sun and the local lights on their way through the global height fog (single scattering with extinction); off = lights ignore the fog on the way in. */
    lightExtinction = true;
    /**
     * Offline ground truth: replaces the froxel volume by a brute force march per pixel with exact ray traced visibility for every sample, averaged
     * over the frames of a static camera (`referenceSteps` samples per pixel and frame). Needs ray queries. Used by bench/scenes/q-fog.
     */
    reference = false;
    /** Samples per pixel and frame of the ground truth march. */
    referenceSteps = 48;
    private readonly list: FogVolume[] = [];
    private readonly params: GpuBuffer;
    private readonly volumeBuffer: GpuBuffer;
    private readonly paramStore = new Float32Array(PARAM_FLOATS);
    private readonly volumeStore = new Float32Array(VOLUME_FLOATS * MAX_FOG_VOLUMES);
    private readonly sampler: GpuSampler;
    private inject: ComputePipeline | null = null;
    private integrate: ComputePipeline | null = null;
    private applyPipeline: ComputePipeline | null = null;
    private volumes: GpuTexture[] = [];
    private integrated: GpuTexture | null = null;
    private current = 0;
    private sizeKey = "";
    private lastFrame = -10;
    private lastRange = "";
    private inputs: FogInputs | null = null;
    private injectRt: ComputePipeline | null = null;
    private referencePipeline: ComputePipeline | null = null;
    private accum: GpuTexture | null = null;
    private referenceCount = 0;
    private referenceKey = "";

    constructor() {
        super();
        this.enabled = false;
        this.params = createBuffer({ size: PARAM_FLOATS * 4, stride: PARAM_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova fog params" });
        this.volumeBuffer = createBuffer({
            size: VOLUME_FLOATS * 4 * MAX_FOG_VOLUMES, stride: VOLUME_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova fog volumes",
        });
        this.sampler = createSampler({ filter: "linear", address: "clamp", name: "nova fog sampler" });
    }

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
        if (!this.enabled || !this.integrated || this.lastFrame < 0) return null;
        return { volume: this.integrated, near: Math.max(this.near, 0.01), far: Math.max(this.far, Math.max(this.near, 0.01) * 2), slices: Math.max(1, Math.round(this.resolution[2])) };
    }

    /** Drops the temporal history (the next frame starts from the new sample alone) and restarts the ground truth average. */
    reset(): void {
        this.lastFrame = -10;
        this.referenceCount = 0;
    }

    /** Whether this frame can trace rays for the fog (the renderer builds the acceleration structure for it). */
    get wantsRays(): boolean {
        return this.enabled && (this.reference || this.rayTracedSun || this.localShadows) && rayTracingSupported();
    }

    private ensure(): boolean {
        const [x, y, z] = this.resolution.map((v) => Math.max(1, Math.round(v))) as [number, number, number];
        const key = `${x}x${y}x${z}`;
        if (key === this.sizeKey) return false;
        this.freeTextures();
        const usage = TextureUsage.Storage | TextureUsage.Sampled;
        this.volumes = [0, 1].map((i) => createTexture({ width: x, height: y, depth: z, format: "rgba16float", usage, name: `nova fog volume ${i}` }));
        this.integrated = createTexture({ width: x, height: y, depth: z, format: "rgba16float", usage, name: "nova fog integrated" });
        this.sizeKey = key;
        return true;
    }

    private freeTextures(): void {
        for (const t of this.volumes) t.dispose();
        this.integrated?.dispose();
        this.volumes = [];
        this.integrated = null;
        this.sizeKey = "";
    }

    private packVolumes(): number {
        const s = this.volumeStore;
        let n = 0;
        for (const v of this.list) {
            if (!v.enabled || v.density <= 0) continue;
            const o = n * VOLUME_FLOATS;
            const c = Math.cos(v.rotationY), sn = Math.sin(v.rotationY);
            const hx = Math.max(v.size[0] / 2, 1e-3), hy = Math.max(v.size[1] / 2, 1e-3), hz = Math.max(v.size[2] / 2, 1e-3);
            const [px, py, pz] = v.position;
            // local = R^T (p - center) / half extent, with R the rotation around +Y.
            s.set([c / hx, 0, -sn / hx, -(c * px - sn * pz) / hx], o);
            s.set([0, 1 / hy, 0, -py / hy], o + 4);
            s.set([sn / hz, 0, c / hz, -(sn * px + c * pz) / hz], o + 8);
            s.set([v.color[0], v.color[1], v.color[2], v.density], o + 12);
            s.set([v.shape === "ellipsoid" ? 1 : 0, Math.min(1, Math.max(0.001, v.edge)), 0, 0], o + 16);
            if (++n === MAX_FOG_VOLUMES) break;
        }
        if (n > 0) this.volumeBuffer.write(s.subarray(0, n * VOLUME_FLOATS));
        return n;
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (!this.inputs || !ctx.perspective) return input;
        if (this.reference && this.inputs.tlas) return this.applyReference(ctx, input);
        const grid = this.resolution.map((v) => Math.max(1, Math.round(v))) as [number, number, number];
        const recreated = this.ensure();
        const near = Math.max(this.near, 0.01), far = Math.max(this.far, near * 2);
        const range = `${near},${far},${ctx.focal[0]},${ctx.focal[1]}`;
        // The history only helps when it is of the previous frame and of the same grid and range (focal changes with the field of view).
        const useHistory = !recreated && this.lastFrame === ctx.frame - 1 && range === this.lastRange;
        this.lastRange = range;
        this.lastFrame = ctx.frame;
        const inputs = this.inputs;
        this.packParams(ctx, grid, near, far, useHistory ? Math.min(1, Math.max(0.02, this.temporalWeight)) : 1, 0, 0);

        this.integrate ??= createComputePipeline({ file: "nova/fog_integrate.slang", entry: "main", name: "nova fog integrate" });
        this.applyPipeline ??= createComputePipeline({ file: "nova/fog_apply.slang", entry: "main", name: "nova fog apply" });
        const cur = this.volumes[this.current]!, history = this.volumes[1 - this.current]!;
        const rt = rayTracingSupported();
        const inject = rt
            ? (this.injectRt ??= createComputePipeline({ file: "nova/fog_inject.slang", entry: "main", name: "nova fog inject (rt)", defines: ["NOVA_RT"] }))
            : (this.inject ??= createComputePipeline({ file: "nova/fog_inject.slang", entry: "main", name: "nova fog inject" }));
        inject.dispatchThreads({
            frame: ctx.frameBuffer, fog: this.params, volumes: this.volumeBuffer, lights: inputs.lights, shadow: inputs.shadow, env: inputs.env,
            instances: inputs.instances, materials: inputs.materials, linearClamp: inputs.linearClamp, ...(rt && inputs.tlas ? { tlas: inputs.tlas } : {}),
            output: cur.uav, history, samp: this.sampler,
        }, grid);
        this.integrate.dispatchThreads({ fog: this.params, volume: cur, output: this.integrated!.uav }, [grid[0], grid[1]]);
        const output = ctx.acquire(input.width, input.height);
        this.applyPipeline.dispatchThreads({
            frame: ctx.frameBuffer, fog: this.params, linearDepth: ctx.linearDepth(), input, output: output.uav, integrated: this.integrated,
            exposureState: ctx.exposure, samp: this.sampler, size: [input.width, input.height],
        }, [input.width, input.height]);
        this.current = 1 - this.current;
        return output;
    }

    private packParams(ctx: PostContext, grid: readonly [number, number, number], near: number, far: number, weight: number, steps: number, count: number): void {
        const count_ = this.packVolumes();
        const p = this.paramStore;
        const phase = ctx.frame % 16 + 1;
        const tracing = !!this.inputs?.tlas && rayTracingSupported();
        const flags = (tracing && this.rayTracedSun && this.inputs!.rtSun ? 1 : 0) | (tracing && this.localShadows ? 2 : 0) | (this.lightExtinction ? 4 : 0);
        p.set([this.density, this.heightFalloff, this.baseHeight, Math.max(-0.99, Math.min(0.99, this.anisotropy))], 0);
        p.set([this.albedo[0], this.albedo[1], this.albedo[2], this.ambientScale], 4);
        p.set([near, far, count_, this.sunScale], 8);
        p.set([halton(phase, 2), halton(phase, 3), halton(phase, 5), weight], 12);
        p.set([ctx.focal[0], ctx.focal[1], this.coverSky ? 1 : 0, 0], 16);
        p.set([grid[0], grid[1], grid[2], 0], 20);
        p.set([flags, Math.max(1, Math.min(16, Math.round(this.localShadowRays))), steps, count], 24);
        this.params.write(p);
    }

    /** Ground truth: a per pixel march with exact visibility, averaged over frames (see {@link reference}). */
    private applyReference(ctx: PostContext, input: GpuTexture): GpuTexture {
        const inputs = this.inputs!;
        const near = Math.max(this.near, 0.01), far = Math.max(this.far, near * 2);
        const key = `${input.width}x${input.height},${near},${far},${this.density},${this.heightFalloff},${this.baseHeight},${this.anisotropy},${this.sunScale},${this.ambientScale},${this.albedo},${this.list.length},${this.lightExtinction}`;
        if (!this.accum || this.accum.width !== input.width || this.accum.height !== input.height) {
            this.accum?.dispose();
            this.accum = createTexture({ width: input.width, height: input.height, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova fog reference" });
            this.referenceCount = 0;
        }
        if (key !== this.referenceKey) {
            this.referenceKey = key;
            this.referenceCount = 0;
        }
        this.packParams(ctx, [1, 1, 1], near, far, 1, Math.max(1, this.referenceSteps), this.referenceCount);
        this.referencePipeline ??= createComputePipeline({ file: "nova/fog_reference.slang", entry: "main", name: "nova fog reference" });
        const output = ctx.acquire(input.width, input.height);
        this.referencePipeline.dispatchThreads({
            frame: ctx.frameBuffer, fog: this.params, volumes: this.volumeBuffer, lights: inputs.lights, env: inputs.env, instances: inputs.instances,
            materials: inputs.materials, linearClamp: inputs.linearClamp, tlas: inputs.tlas!, linearDepth: ctx.linearDepth(), input, output: output.uav,
            accum: this.accum.uav, exposureState: ctx.exposure, size: [input.width, input.height],
        }, [input.width, input.height]);
        this.referenceCount++;
        return output;
    }

    dispose(): void {
        this.freeTextures();
        this.accum?.dispose();
        this.params.dispose();
        this.volumeBuffer.dispose();
        this.sampler.dispose();
    }
}
