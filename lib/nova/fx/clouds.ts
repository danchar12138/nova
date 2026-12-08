// Volumetric clouds (PLAN 12.15, P12): a cloud layer between two altitudes, ray marched per pixel in `renderer.effects` (so it works in every render
// mode and in the sky as well as in front of distant scenery). A procedural weather map (coverage, cloud type) drifts with the wind; the density
// comes from tiling Perlin-Worley / Worley noise textures generated on the GPU; the lighting is the sun through the layer plus the sky ambient. The
// sun and the sky come from the renderer (use an Atmosphere: the sun color and the ambient follow the time of day, so the clouds turn orange at
// sunset and dark at night). Shaders: nova/cloud_noise, nova/clouds.
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
} from "../gpu";
import { PostEffect, type PostContext } from "../render/post";

const PARAM_FLOATS = 36;
const SHAPE_SIZE = 128, DETAIL_SIZE = 32, WEATHER_SIZE = 256;

/** Cloud layer settings; every field can be changed at any time (a {@link Weather} controller animates them). */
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
     * Offline ground truth: replaces the cloud march by a Monte Carlo volume path tracer (delta tracking, every scattering order, the sun, the sky and
     * the ground as lights), averaged over the frames of a static camera. Slow; for measuring the march against it (bench/scenes/q-fog).
     */
    reference = false;
    /** Paths per pixel and frame of the ground truth. */
    referencePaths = 1;

    private params: GpuBuffer | null = null;
    private readonly store = new Float32Array(PARAM_FLOATS);
    private shape: GpuTexture | null = null;
    private detail: GpuTexture | null = null;
    private weather: GpuTexture | null = null;
    private sampler: GpuSampler | null = null;
    private pipeline: ComputePipeline | null = null;
    private readonly noisePipes: ComputePipeline[] = [];
    private referencePipeline: ComputePipeline | null = null;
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
        s.set([this.sunScale, this.ambientScale, Math.min(0.95, Math.max(0, this.anisotropy)), 0], 8);
        s.set([1 / this.shapeSize, 1 / this.detailSize, this.erosion, this.type], 12);
        s.set([this.steps, this.lightSteps, this.maxDistance, this.fadeDistance], 16);
        s.set([ctx.focal[0], ctx.focal[1], 1, ctx.frame % 64], 20);
        s.set([1 / this.weatherSize, this.darkening, this.groundAlbedo, this.powder], 24);
        s.set([this.skyFloor, this.skyExtinction, this.skyGlow, 0], 28);
        s.set([this.scatterEnergy, this.scatterExtinction, this.scatterPhase, Math.max(1, Math.min(8, Math.round(this.scatterOctaves)))], 32);
        this.params!.write(s);
        if (this.reference) return this.applyReference(ctx, input);
        this.pipeline ??= createComputePipeline({ file: "nova/clouds.slang", entry: "main", name: "nova clouds" });
        const output = ctx.acquire(input.width, input.height);
        this.pipeline.dispatchThreads({
            frame: ctx.frameBuffer, clouds: this.params!, shapeTex: this.shape!, detailTex: this.detail!, weatherTex: this.weather!, linearDepth: ctx.linearDepth(),
            input, output: output.uav, exposureState: ctx.exposure, env: ctx.env, samp: this.sampler!, size: [input.width, input.height],
        }, [input.width, input.height]);
        return output;
    }

    /** Ground truth path tracer (see {@link reference}). */
    private applyReference(ctx: PostContext, input: GpuTexture): GpuTexture {
        const cam = `${this.windTime},${this.base},${this.top},${this.coverage},${this.density},${this.anisotropy},${this.groundAlbedo},${this.darkening},${this.sunScale},${this.ambientScale},${this.type},${this.erosion},${this.maxDistance}`;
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
        this.shape?.dispose();
        this.detail?.dispose();
        this.weather?.dispose();
        this.sampler?.dispose();
        this.params?.dispose();
        this.pipeline?.dispose();
        for (const pipe of this.noisePipes) pipe.dispose();
        this.noisePipes.length = 0;
        this.shape = this.detail = this.weather = null;
    }
}
