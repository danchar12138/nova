// Volumetric clouds (PLAN 12.15, P12): a cloud layer between two altitudes, ray marched per pixel in `renderer.effects` (so it works in every render
// mode and in the sky as well as in front of distant scenery). A procedural weather map (coverage, cloud type) drifts with the wind; the density
// comes from tiling Perlin-Worley / Worley noise textures generated on the GPU; the lighting is the sun through the layer plus the sky ambient. The
// sun and the sky come from the renderer (use an Atmosphere: the sun color and the ambient follow the time of day, so the clouds turn orange at
// sunset and dark at night). Shaders: nova/cloud_noise, nova/clouds.
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
} from "../gpu";
import { PostEffect, type PostContext } from "../render/post";

const PARAM_FLOATS = 44;
const SKY_BYTES = 76; // CloudSky in cloudcommon.slang
const SHAPE_SIZE = 128, DETAIL_SIZE = 32, WEATHER_SIZE = 256;
/** Cells of the light cache (kMsXZ, kMsY in lib/shaders/nova/cloudcommon.slang). */
const CACHE_XZ = 128, CACHE_Y = 24;

/** Cloud layer settings; every field can be changed at any time (a {@link Weather} controller animates them).
 * @example const volume = new VolumetricClouds();
 */
export class VolumetricClouds extends PostEffect {
    readonly name = "clouds";
    /** Altitude of the bottom and the top of the layer above the y = 0 plane, meters. */
    base = 1500;
    top = 4200;
    /** Fraction of the sky that is covered (0 clear .. 1 overcast). */
    coverage = 0.5;
    /** Cloud type: 0 flat stratus layers, 1 tall rounded cumulus. */
    type = 0.7;
    /** Extinction of full density cloud, 1/m (0.04 = a visibility of 25 m inside the cloud). */
    density = 0.045;
    /** Wind: direction (x, z; need not be unit) and speed, m/s. The weather map and the noise scroll with it. */
    windDirection: [number, number] = [1, 0.3];
    windSpeed = 8;
    /** Multiplier of the sun light and of the sky ambient light scattered by the clouds. */
    sunScale = 1;
    ambientScale = 1;
    /** Forward scattering of the clouds (Henyey-Greenstein g, 0..0.9): the silver lining toward the sun. */
    anisotropy = 0.6;
    /** Dark powder effect at cloud edges toward the sun, 0..1. */
    powder = 0;
    /** Size of one noise tile of the base shape and of the detail, meters. */
    shapeSize = 9000;
    detailSize = 1200;
    /** How much the detail noise eats away the base shape, 0..1.5. */
    erosion = 0.6;
    /** Size of the weather map tile, meters (clouds repeat after this distance). */
    weatherSize = 22000;
    /** Darkening of rain clouds: 0 white .. 1 heavy dark grey. */
    darkening = 0;
    /** View ray steps and sun samples per step. */
    steps = 40;
    lightSteps = 6;
    /** Divide the march resolution by this factor (1 to 4, default 1). Rays hitting geometry inside the cloud layer still use full-resolution integration. */
    marchDivisor = 1;
    /** Farthest cloud that is drawn, meters, and the distance over which distant clouds fade into the sky (e-folding). */
    maxDistance = 80000;
    fadeDistance = 45000;
    /** Speed multiplier of the cloud movement (also of day-night cycle driven weather clocks). */
    timeScale = 1;
    /**
     * Multiple scattering approximation: the sun light is summed over `scatterOctaves` octaves; every next octave has `scatterEnergy` times the
     * energy, `scatterExtinction` times the extinction and `scatterPhase` times the phase eccentricity of the one before (octave 0 is the single scattering).
     */
    scatterOctaves = 6;
    scatterEnergy = 0.5;
    scatterExtinction = 0.4;
    scatterPhase = 0.5;
    /** Sky and ground light inside the cloud: the share of it that always gets through (it scatters its way in), and the extinction factor of the rest (multiplies the optical depth to the sky). */
    skyFloor = 0.75;
    skyExtinction = 0.08;
    /** Solid angle (steradians) of the bright sky glow around the sun that the clouds scatter like a second sun. */
    skyGlow = 0.6;
    /** Albedo of the ground the clouds are lit from below by (0..1): the sun and the sky light it, it bounces that light back up into the clouds. */
    groundAlbedo = 0.3;
    /**
     * Light cache: the multiple scattering of the sun in the layer (the light that has scattered two or more times inside the clouds) on a 128 x 24 x 128
     * grid that follows the camera, solved as a diffusion (P1 approximation) with a few Jacobi iterations per frame that continue from the last frame's
     * result. It replaces the multiple scattering octaves of the sun near the camera: the clouds are brighter inside and in the shadow of the sun. With
     * it on, lower {@link skyFloor} to 0.33, {@link skyExtinction} to 0.016 and {@link skyGlow} to 0.12 (the cache carries the fill the sky light's
     * floor stood in for). Off by default: on the q-fog clouds view it lowers the FLIP against the ground truth from 0.096 to 0.0875 for about +0.35 ms (ADR 0027,
     * sections Q6 rounds two and three). Nothing is built when it is off or when there are no clouds.
     */
    lightCache = false;
    /** Horizontal size of a light cache cell, meters: the grid covers 128 cells (32 km at the default). */
    lightCacheCell = 250;
    /** Strength of the cached multiple scattering (1 = as solved; the coarse grid's diffusion is about seven times too strong, 0.148 fits the ground truth). */
    lightCacheGain = 0.148;
    /** The first scattering octave the light cache replaces (1 = all multiple scattering of the sun, 3 = the octaves from the third on). */
    lightCacheFrom = 1;
    /** Strength of the light cache's sky and ground light channel (1 = as solved; same coarse grid, same fitted factor as {@link lightCacheGain}). */
    lightCacheSkyGain = 0;
    /** Share of the sky light that always gets through where the light cache holds the rest of it (the cache replaces the part {@link skyFloor} stood in for). */
    lightCacheSkyFloor = 0.1;
    /** Extinction factor of the sky and ground light's first scattering that feeds the cache (1 = the optical depth to the sky as is). */
    lightCacheSkyExtinction = 1;
    /**
     * Strength of the direction of the cached light, 0 = isotropic: every cell also stores the direction the diffusion moves the light in (the gradient
     * of the mean radiance over sigma times this) and the march lights the cloud brighter when the eye looks along the flux than against it.
     */
    lightCacheDirectional = 0;
    /** Diffusion iterations per frame (the first frame runs many more). */
    lightCacheIterations = 12;
    /**
     * Offline ground truth: replaces the cloud march by a Monte Carlo volume path tracer (delta tracking, every scattering order, the sun, the sky and
     * the ground as lights), averaged over the frames of a static camera. Slow; for measuring the march against it.
     */
    reference = false;
    /** Paths per pixel and frame of the ground truth. */
    referencePaths = 1;
    /** Highest scattering order of the ground truth (0 = single scattering only; diagnostics: splits the error of the march into its single and multiple scattering parts). */
    referenceBounces = 48;
    /** Diagnostics: bit 0 drops the sun from the clouds' light, bit 1 drops the sky (with its glow around the sun) and the ground light (the march and the ground truth alike). */
    diag = 0;

    private params: GpuBuffer | null = null;
    private readonly store = new Float32Array(PARAM_FLOATS);
    private shape: GpuTexture | null = null;
    private detail: GpuTexture | null = null;
    private weather: GpuTexture | null = null;
    private sampler: GpuSampler | null = null;
    private pipeline: ComputePipeline | null = null;
    private skyPipeline: ComputePipeline | null = null;
    private sky: GpuBuffer | null = null;
    private reducedPipeline: ComputePipeline | null = null;
    private compositePipeline: ComputePipeline | null = null;
    private readonly noisePipes: ComputePipeline[] = [];
    private referencePipeline: ComputePipeline | null = null;
    private cacheSetup: GpuTexture | null = null;
    private readonly cacheLight: (GpuTexture | null)[] = [null, null];
    private cacheSourcePipeline: ComputePipeline | null = null;
    private cacheStepPipeline: ComputePipeline | null = null;
    private cacheGradPipeline: ComputePipeline | null = null;
    private readonly cacheDir: (GpuTexture | null)[] = [null, null];
    private cacheWarm = false;
    private cacheLatest = 0;
    private accum: GpuTexture | null = null;
    private referenceCount = 0;
    private referenceKey = "";
    private windTime = 0;
    private lastFrame = -1;

    /** Cloud time in seconds (the position of the weather map in the wind). Set it to jump to a different sky. */
    get cloudTime(): number { return this.windTime; }
    set cloudTime(v: number) { this.windTime = v; }

    private build(): void {
        const usage = TextureUsage.Storage | TextureUsage.Sampled;
        this.shape = createTexture({ width: SHAPE_SIZE, height: SHAPE_SIZE, depth: SHAPE_SIZE, format: "rgba8unorm", usage, name: "nova cloud shape" });
        this.detail = createTexture({ width: DETAIL_SIZE, height: DETAIL_SIZE, depth: DETAIL_SIZE, format: "rgba8unorm", usage, name: "nova cloud detail" });
        this.weather = createTexture({ width: WEATHER_SIZE, height: WEATHER_SIZE, format: "rgba8unorm", usage, name: "nova cloud weather" });
        this.sampler = createSampler({ filter: "linear", address: "repeat", name: "nova cloud sampler" });
        this.params = createBuffer({ size: PARAM_FLOATS * 4, stride: PARAM_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova cloud params" });
        const gen = (entry: string, groups: readonly [number, number, number], size: number): void => {
            const pipe = createComputePipeline({ file: "nova/cloud_noise.slang", entry, name: `nova cloud ${entry}` });
            pipe.dispatchThreads({ shape: this.shape!.uav, detail: this.detail!.uav, weather: this.weather!.uav, size }, groups);
            this.noisePipes.push(pipe);
        };
        gen("shape", [SHAPE_SIZE, SHAPE_SIZE, SHAPE_SIZE], SHAPE_SIZE);
        gen("detail", [DETAIL_SIZE, DETAIL_SIZE, DETAIL_SIZE], DETAIL_SIZE);
        gen("weather", [WEATHER_SIZE, WEATHER_SIZE, 1], WEATHER_SIZE);
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (!ctx.perspective || this.coverage <= 0.001) return input;
        if (!this.shape) this.build();
        if (ctx.frame !== this.lastFrame) {
            this.windTime += Math.min(Math.max(ctx.deltaTime, 0), 0.25) * this.timeScale;
            this.lastFrame = ctx.frame;
        }
        const wl = Math.hypot(this.windDirection[0], this.windDirection[1]) || 1;
        const s = this.store;
        s.set([this.base, Math.max(this.top, this.base + 10), Math.min(1, Math.max(0, this.coverage)), this.density], 0);
        s.set([this.windDirection[0] / wl, this.windDirection[1] / wl, this.windSpeed, this.windTime], 4);
        s.set([this.sunScale, this.ambientScale, Math.min(0.95, Math.max(0, this.anisotropy)), this.referenceBounces], 8);
        s.set([1 / this.shapeSize, 1 / this.detailSize, this.erosion, this.type], 12);
        s.set([this.steps, this.lightSteps, this.maxDistance, this.fadeDistance], 16);
        s.set([ctx.focal[0], ctx.focal[1], 1, ctx.frame % 64], 20);
        s.set([1 / this.weatherSize, this.darkening, this.groundAlbedo, this.powder], 24);
        const cached = this.lightCache && !this.reference && (this.lightCacheGain > 0 || this.lightCacheSkyGain > 0);
        const directional = cached && Number.isFinite(this.lightCacheDirectional) ? this.lightCacheDirectional : 0;
        s.set([this.skyFloor, this.skyExtinction, this.skyGlow, 0], 28);
        s.set([this.scatterEnergy, this.scatterExtinction, this.scatterPhase, Math.max(1, Math.min(8, Math.round(this.scatterOctaves)))], 32);
        s.set([Math.max(20, this.lightCacheCell), cached ? Math.max(0, this.lightCacheGain) : 0, Math.max(1, Math.round(this.lightCacheFrom)), this.diag], 36);
        s.set([cached ? Math.max(0, this.lightCacheSkyGain) : 0, Math.min(1, Math.max(0, this.lightCacheSkyFloor)), directional, Math.max(0, this.lightCacheSkyExtinction)], 40);
        this.params!.write(s);
        if (this.reference) return this.applyReference(ctx, input);
        this.sky ??= createBuffer({ size: SKY_BYTES, stride: SKY_BYTES, usage: BufferUsage.Storage, name: "nova cloud sky light" });
        this.skyPipeline ??= createComputePipeline({ file: "nova/cloud_sky.slang", entry: "main", name: "nova cloud sky" });
        this.skyPipeline.dispatch({ frame: ctx.frameBuffer, clouds: this.params!, env: ctx.env, output: this.sky.uav }, [1]);
        if (cached) this.updateCache(ctx, directional !== 0);
        const output = ctx.acquire(input.width, input.height);
        const bindings = {
            frame: ctx.frameBuffer, clouds: this.params!, shapeTex: this.shape!, detailTex: this.detail!, msTex: this.cacheLight[this.cacheLatest] ?? this.shape!,
            dirSunTex: this.cacheDir[0] ?? this.shape!, dirEnvTex: this.cacheDir[1] ?? this.shape!,
            weatherTex: this.weather!, exposureState: ctx.exposure, sky: this.sky, samp: this.sampler!,
        };
        const size: [number, number] = [input.width, input.height];
        const divisor = Number.isFinite(this.marchDivisor) ? Math.min(4, Math.max(1, Math.round(this.marchDivisor))) : 1;
        const full = { ...bindings, linearDepth: ctx.linearDepth(), input, output: output.uav, size };
        if (divisor === 1) {
            this.pipeline ??= createComputePipeline({ file: "nova/clouds.slang", entry: "main", name: "nova clouds" });
            this.pipeline.dispatchThreads(full, size);
        } else {
            this.reducedPipeline ??= createComputePipeline({ file: "nova/clouds.slang", entry: "main", name: "nova clouds reduced", defines: ["NOVA_CLOUD_REDUCED"] });
            this.compositePipeline ??= createComputePipeline({ file: "nova/clouds.slang", entry: "main", name: "nova clouds composite", defines: ["NOVA_CLOUD_COMPOSITE"] });
            const smallSize: [number, number] = [Math.ceil(input.width / divisor), Math.ceil(input.height / divisor)];
            const reduced = ctx.acquire(...smallSize);
            try {
                this.reducedPipeline.dispatchThreads({ ...bindings, output: reduced.uav, size: smallSize }, smallSize);
                this.compositePipeline.dispatchThreads({ ...full, reduced }, size);
            } finally {
                ctx.release(reduced);
            }
        }
        return output;
    }

    /** Light cache: the source of the single scattered light of every cell, then diffusion iterations (see {@link lightCache}). */
    private updateCache(ctx: PostContext, directional: boolean): void {
        if (!this.cacheSetup) {
            const usage = TextureUsage.Storage | TextureUsage.Sampled;
            const make = (name: string): GpuTexture => createTexture({ width: CACHE_XZ, height: CACHE_Y, depth: CACHE_XZ, format: "rgba32float", usage, name });
            this.cacheSetup = make("nova cloud light setup");
            this.cacheLight[0] = make("nova cloud light a");
            this.cacheLight[1] = make("nova cloud light b");
            this.cacheSourcePipeline = createComputePipeline({ file: "nova/cloud_light_source.slang", entry: "main", name: "nova cloud light source" });
            this.cacheStepPipeline = createComputePipeline({ file: "nova/cloud_light_step.slang", entry: "main", name: "nova cloud light step" });
            this.cacheWarm = false;
        }
        this.cacheSourcePipeline!.dispatchThreads({
            frame: ctx.frameBuffer, clouds: this.params!, shapeTex: this.shape!, detailTex: this.detail!, weatherTex: this.weather!, sky: this.sky!,
            samp: this.sampler!, setup: this.cacheSetup.uav,
        }, [CACHE_XZ, CACHE_Y, CACHE_XZ]);
        const iterations = this.cacheWarm ? Math.max(1, Math.round(this.lightCacheIterations)) : 96;
        this.cacheWarm = true;
        for (let i = 0; i < iterations; i++) {
            const from = this.cacheLatest, to = 1 - from;
            this.cacheStepPipeline!.dispatchThreads({
                frame: ctx.frameBuffer, clouds: this.params!, setup: this.cacheSetup, previous: this.cacheLight[from]!, next: this.cacheLight[to]!.uav,
            }, [CACHE_XZ, CACHE_Y, CACHE_XZ]);
            this.cacheLatest = to;
        }
        if (!directional) return;
        if (!this.cacheGradPipeline) {
            const usage = TextureUsage.Storage | TextureUsage.Sampled;
            const make = (name: string): GpuTexture => createTexture({ width: CACHE_XZ, height: CACHE_Y, depth: CACHE_XZ, format: "rgba16float", usage, name });
            this.cacheDir[0] = make("nova cloud light dir sun");
            this.cacheDir[1] = make("nova cloud light dir sky");
            this.cacheGradPipeline = createComputePipeline({ file: "nova/cloud_light_grad.slang", entry: "main", name: "nova cloud light grad" });
        }
        this.cacheGradPipeline.dispatchThreads({
            clouds: this.params!, setup: this.cacheSetup, light: this.cacheLight[this.cacheLatest]!, dirSun: this.cacheDir[0]!.uav, dirEnv: this.cacheDir[1]!.uav,
        }, [CACHE_XZ, CACHE_Y, CACHE_XZ]);
    }

    /** Ground truth path tracer (see {@link reference}). */
    private applyReference(ctx: PostContext, input: GpuTexture): GpuTexture {
        const cam = `${this.windTime},${this.base},${this.top},${this.coverage},${this.density},${this.anisotropy},${this.groundAlbedo},${this.referenceBounces},${this.diag},${this.darkening},${this.sunScale},${this.ambientScale},${this.type},${this.erosion},${this.maxDistance}`;
        if (!this.accum || this.accum.width !== input.width || this.accum.height !== input.height) {
            this.accum?.dispose();
            this.accum = createTexture({ width: input.width, height: input.height, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova cloud reference" });
            this.referenceCount = 0;
        }
        if (cam !== this.referenceKey) { this.referenceKey = cam; this.referenceCount = 0; }
        this.referencePipeline ??= createComputePipeline({ file: "nova/cloud_reference.slang", entry: "main", name: "nova cloud reference" });
        const output = ctx.acquire(input.width, input.height);
        this.referencePipeline.dispatchThreads({
            frame: ctx.frameBuffer, clouds: this.params!, shapeTex: this.shape!, detailTex: this.detail!, weatherTex: this.weather!, linearDepth: ctx.linearDepth(),
            input, output: output.uav, accum: this.accum.uav, exposureState: ctx.exposure, env: ctx.env, samp: this.sampler!, size: [input.width, input.height],
            count: this.referenceCount, paths: Math.max(1, Math.round(this.referencePaths)),
        }, [input.width, input.height]);
        this.referenceCount++;
        return output;
    }

    dispose(): void {
        this.accum?.dispose();
        this.referencePipeline?.dispose();
        this.cacheSetup?.dispose();
        this.cacheLight[0]?.dispose();
        this.cacheLight[1]?.dispose();
        this.cacheSourcePipeline?.dispose();
        this.cacheStepPipeline?.dispose();
        this.cacheGradPipeline?.dispose();
        this.cacheDir[0]?.dispose();
        this.cacheDir[1]?.dispose();
        this.cacheDir[0] = this.cacheDir[1] = null;
        this.cacheSetup = this.cacheSourcePipeline = this.cacheStepPipeline = this.cacheGradPipeline = null;
        this.cacheLight[0] = this.cacheLight[1] = null;
        this.shape?.dispose();
        this.detail?.dispose();
        this.weather?.dispose();
        this.sampler?.dispose();
        this.params?.dispose();
        this.pipeline?.dispose();
        this.skyPipeline?.dispose();
        this.sky?.dispose();
        this.reducedPipeline?.dispose();
        this.compositePipeline?.dispose();
        for (const pipe of this.noisePipes) pipe.dispose();
        this.noisePipes.length = 0;
        this.shape = this.detail = this.weather = null;
    }
}
