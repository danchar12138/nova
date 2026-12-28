import { BUILTIN_MATERIAL_DEFINES } from "../render/material-defines";
import { NovaError } from "../errors";
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
} from "../gpu";
import { PostEffect, type PostContext } from "../render/post";

const N = 256;
const CAUSTIC_DEPTHS = 8;
const CAUSTIC_CELL = 0.5;
const MAX_IMPULSES = 16;
const PARAM_FLOATS = 24 + MAX_IMPULSES * 8;

interface Cascade {
    h0: GpuTexture;
    specA: GpuTexture;
    specB: GpuTexture;
    tmpA: GpuTexture;
    tmpB: GpuTexture;
    disp: GpuTexture;
    slope: GpuTexture;
    key: string;
}

/** Water surface waves (水面波浪) from two GPU FFT cascades for a perspective view. Project supplies wind (m/s, degrees from +x toward +z),
 * absorption (1/m RGB) and linear scattered light colour. Disturbances affect surface shading, not ray transport.
 */
export class Ocean extends PostEffect {
    readonly name = "ocean";
    /** Height of the mean sea level (y), meters. */
    seaLevel = 0;
    constructor(public windSpeed: number, public windDirection: number, public absorption: [number, number, number],
        public scatterColor: [number, number, number]) {
        super();
        this.validate();
    }

    private validate(): void {
        if (![this.absorption, this.scatterColor].every(rgb => Array.isArray(rgb) && rgb.length === 3 && [0, 1, 2].every(i => Number.isFinite(rgb[i]) && rgb[i]! >= 0))
            || !Number.isFinite(this.windDirection) || ![this.windSpeed, this.caustics, this.foam].every(v => Number.isFinite(v) && v >= 0)) {
            throw new NovaError("NV-RENDER-0001", "Ocean requires finite wind direction, nonnegative wind speed, absorption RGB, scatter RGB, foam and caustics");
        }
    }
    /** Wave height and surface slope multiplier (水面起伏、波高). 1 uses the wind-driven spectrum.
     * Applies to the whole {@link Ocean} surface, including lake views. */
    waveScale = 1;
    /** Horizontal choppiness (sharper crests), 0..2. */
    choppy = 1.1;
    /** Size of the two wave patches, meters (they repeat after this distance; the small one adds detail). */
    patchSize: [number, number] = [260, 37];
    /** Water depth for the wave speed (deep water: 500). */
    depth = 500;
    /** Random seed of the wave spectrum. */
    seed = 7;
    /** Crest subsurface intensity. */
    subsurface = 0;
    /** Foam intensity from the wave Jacobian. Zero disables foam. */
    foam = 0;
    foamThreshold = 0.82;
    foamDecay = 0.9;
    foamBrightness = 0.8;
    /** Depth over which waves flatten toward the shore (m). */
    shallowDepth = 2.5;
    /**
     * Strength of the direct solar transmission correction on underwater receivers (0 disables it, 1 is physical strength).
     * FFT waves focus sunlight with Fresnel loss and absorption. Geometry queries preserve the receiver BRDF and indirect/emissive light.
     * Requires a ray scene with receiver shading resources.
     */
    caustics = 0;
    /** Roughness of the sun glint. */
    glintRoughness = 0.07;
    /** How far underwater you can see at most, meters (the fog saturates there). */
    underwaterVisibility = 80;
    /** Farthest water that is drawn, meters. */
    maxDistance = 100000;
    /** Wave animation speed multiplier. */
    timeScale = 1;

    private impulses: number[][] = [];
    /** Add a radial wave to the visible height and normal field. World x/z, amplitude and width in metres, speed in m/s,
     * lifetime in wave seconds. At most 16 live impulses; overflow throws. Does not change physics or photon caustics.
     * @example ocean.disturb(0, 1, 0.04, 0.3, 1.5, 2);
     */
    disturb(x: number, z: number, amplitude: number, width: number, speed: number, lifetime: number): void {
        if (![x, z, amplitude, width, speed, lifetime].every(Number.isFinite) || width <= 0 || speed < 0 || lifetime <= 0) {
            throw new RangeError("invalid ocean disturbance");
        }
        this.impulses = this.impulses.filter(v => this.clock - v[3]! < v[6]!);
        if (this.impulses.length >= MAX_IMPULSES) throw new RangeError(`Ocean supports ${MAX_IMPULSES} live impulses`);
        this.impulses.push([x, z, amplitude, this.clock, width, speed, lifetime, 0]);
    }

    /** Unitless smooth wetness mask at world elevation y, between sea level and dryHeight metres above it.
     * The project chooses receivers and material response. This samples mean water level, not the FFT surface.
     * @example const wet = ocean.wetnessAt(ground.position.y, 0.2);
     */
    wetnessAt(y: number, dryHeight: number): number {
        if (!Number.isFinite(y) || !Number.isFinite(dryHeight) || dryHeight <= 0) throw new RangeError("invalid shoreline height");
        const t = Math.min(1, Math.max(0, (y - this.seaLevel) / dryHeight));
        return 1 - t * t * (3 - 2 * t);
    }

    private cascades: Cascade[] = [];
    private params: GpuBuffer | null = null;
    private causticMap: GpuTexture | null = null;
    private causticFlux: GpuBuffer | null = null;
    private causticScene: GpuBuffer | null = null;
    private readonly sceneIndices = new Uint32Array(8);
    private fftParams: GpuBuffer[] = [];
    private readonly store = new Float32Array(PARAM_FLOATS);
    private sampler: GpuSampler | null = null;
    private pipes = new Map<string, ComputePipeline>();
    private clock = 0;
    private lastFrame = -1;

    private pipe(file: string, entry: string, trace = false, rayDefines: readonly string[] = []): ComputePipeline {
        const key = `${file}:${entry}:${trace}:${rayDefines.join("+")}`;
        let p = this.pipes.get(key);
        if (!p) { p = createComputePipeline({ file, entry, name: `nova ${file.replace("nova/", "").replace(".slang", "")} ${entry}`, defines: trace ? [...BUILTIN_MATERIAL_DEFINES, ...rayDefines, "NOVA_OCEAN_SHADOWS"] : [...rayDefines] }); this.pipes.set(key, p); }
        return p;
    }

    /** Simulated wave time, seconds (set it to jump to another wave state). */
    get waveTime(): number { return this.clock; }
    set waveTime(v: number) { this.clock = v; }

    private ensure(): void {
        if (this.cascades.length) return;
        const usage = TextureUsage.Storage | TextureUsage.Sampled;
        const make = (name: string, format: string): GpuTexture => createTexture({ width: N, height: N, format, usage, name });
        for (let i = 0; i < 2; i++) {
            this.cascades.push({
                h0: make(`nova ocean h0 ${i}`, "rgba32float"), specA: make(`nova ocean spec A ${i}`, "rgba32float"), specB: make(`nova ocean spec B ${i}`, "rgba32float"),
                tmpA: make(`nova ocean tmp A ${i}`, "rgba32float"), tmpB: make(`nova ocean tmp B ${i}`, "rgba32float"),
                disp: make(`nova ocean disp ${i}`, "rgba16float"), slope: make(`nova ocean slope ${i}`, "rgba16float"), key: "",
            });
        }
        this.params = createBuffer({ size: PARAM_FLOATS * 4, stride: PARAM_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova ocean params" });
        this.sampler = createSampler({ filter: "linear", address: "repeat", name: "nova ocean sampler" });
    }

    private fftBlock(i: number, dt: number): Record<string, unknown> {
        const c = this.cascades[i]!;
        const patch = this.patchSize[i]!;
        // The small cascade keeps only waves shorter than the big one resolves; the spectrum amplitude is the Phillips constant.
        return {
            h0: c.h0.uav, specA: c.specA.uav, specB: c.specB.uav, tmpA: c.tmpA.uav, tmpB: c.tmpB.uav, disp: c.disp.uav, slope: c.slope.uav,
            patch, time: this.clock, windSpeed: this.windSpeed, windAngle: (this.windDirection * Math.PI) / 180, amplitude: 0.0081 * (i === 0 ? 0.15 : 0.02), depth: this.depth,
            choppy: this.choppy, foamDecay: this.foamDecay, foamThreshold: this.foamThreshold, foamGain: 4, dt, n: N, seed: this.seed + i * 17,
            smallWaves: i === 0 ? 0.25 : 0.02,
        };
    }

    /** Advance the two FFT wave fields without drawing a water surface or requiring a camera.
     * Borrowed GPU textures (displacement and slope/foam) are overwritten on subsequent updates.
     * Use the same frame id for custom shading and apply. Only the first call advances time and foam.
     * @example const waves = ocean.updateWaves(ctx.frame, ctx.deltaTime);
     */
    updateWaves(frame: number, deltaTime: number): readonly { displacement: GpuTexture; slope: GpuTexture; patchSize: number }[] {
        this.validate();
        if (!Number.isSafeInteger(frame) || frame < 0 || !Number.isFinite(deltaTime)) throw new RangeError("invalid wave frame or deltaTime");
        this.ensure();
        if (frame !== this.lastFrame) {
            const dt = Math.min(Math.max(deltaTime, 0), 0.1) * this.timeScale;
            this.clock += dt;
            for (let i = 0; i < 2; i++) {
                const c = this.cascades[i]!;
                const key = `${this.patchSize[i]}|${this.windSpeed}|${this.windDirection}|${this.seed}`;
                const block = this.fftBlock(i, dt);
                if (key !== c.key) {
                    this.pipe("nova/ocean_fft.slang", "genH0").dispatchThreads(block, [N, N]);
                    c.key = key;
                }
                this.pipe("nova/ocean_fft.slang", "spectrum").dispatchThreads(block, [N, N]);
                this.pipe("nova/ocean_fft.slang", "ifftRows").dispatch(block, [N]);
                this.pipe("nova/ocean_fft.slang", "ifftCols").dispatch(block, [N]);
                this.pipe("nova/ocean_fft.slang", "foam").dispatchThreads(block, [N, N]);
            }
            this.lastFrame = frame;
        }
        return this.cascades.map((c, i) => ({ displacement: c.disp, slope: c.slope, patchSize: this.patchSize[i]! }));
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        this.validate();
        if (!ctx.perspective) throw new NovaError("NV-RENDER-0001", "Ocean requires a perspective camera");
        const rays = this.caustics > 0 ? ctx.rayScene?.() : null;
        if (this.caustics > 0 && !(rays?.dfg && rays.linearClamp)) {
            throw new NovaError("NV-RENDER-0001", "Ocean caustics require ray queries, scene instances and receiver shading resources");
        }
        this.updateWaves(ctx.frame, ctx.deltaTime);
        const [c0, c1] = this.cascades as [Cascade, Cascade];
        const shadeReceivers = !!(rays?.dfg && rays.linearClamp);
        let receivers: GpuTexture | null = null;
        if (rays?.dfg && rays.linearClamp) {
            this.causticScene ??= createBuffer({ size: 32, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova ocean receiver scene" });
            receivers = ctx.acquire(input.width, input.height);
            this.sceneIndices.set([rays.tlas.srvIndex, rays.instances.srvIndex, rays.materials.srvIndex, rays.dfg.srvIndex, rays.linearClamp.index, rays.shadow?.srvIndex ?? 0xffffffff,
                (rays.rayTracedSun ? 1 : 0) | (rays.pathTraced ? 2 : 0), receivers.srvIndex]);
            // These bindless reads are nested through the receiver table, outside direct shader reflection.
            this.causticScene.sampledTextures = [...(rays.shadow?.sampledTextures ?? []), ...rays.materials.sampledTextures, rays.dfg];
            this.causticScene.write(this.sceneIndices);
        }
        if (this.caustics > 0) {
            this.causticMap ??= createTexture({ width: N, height: N, depth: CAUSTIC_DEPTHS, format: "r16float",
                usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova ocean caustics" });
            const voxels = N * N * CAUSTIC_DEPTHS;
            this.causticFlux ??= createBuffer({ size: voxels * 4, stride: 4, usage: BufferUsage.Storage, name: "nova ocean caustic flux" });
            const params = {
                frame: ctx.frameBuffer, disp0: c0.disp, disp1: c1.disp, slope0: c0.slope, slope1: c1.slope,
                samp: this.sampler!, flux: this.causticFlux.uav, output: this.causticMap!.uav,
                patch0: this.patchSize[0], patch1: this.patchSize[1], waveScale: this.waveScale, cell: CAUSTIC_CELL,
            };
            this.pipe("nova/ocean_caustics.slang", "clearFlux").dispatchThreads({ flux: params.flux }, [voxels]);
            this.pipe("nova/ocean_caustics.slang", "splat", !!rays).dispatchThreads({
                ...params, ...(rays ? { tlas: rays.tlas, instances: rays.instances, materials: rays.materials, seaLevel: this.seaLevel } : {}),
            }, [N * 2, N * 2]);
            this.pipe("nova/ocean_caustics.slang", "resolve").dispatchThreads({ flux: params.flux, output: params.output }, [N, N, CAUSTIC_DEPTHS]);
        }
        const s = this.store;
        s.set([this.seaLevel, this.waveScale, this.patchSize[0], this.patchSize[1]], 0);
        s.set([...this.absorption, this.foam], 4);
        s.set([...this.scatterColor, this.subsurface], 8);
        s.set([ctx.focal[0], ctx.focal[1], CAUSTIC_CELL, this.clock], 12);
        s.set([0, this.shallowDepth, this.caustics, 0], 16);
        s.set([this.glintRoughness, this.underwaterVisibility, this.maxDistance, this.foamBrightness], 20);
        if (this.impulses.length) {
            this.impulses = this.impulses.filter(v => this.clock - v[3]! < v[6]!);
            s.fill(0, 24);
            this.impulses.forEach((v, i) => s.set(v, 24 + i * 8));
        }
        this.params!.write(s);
        if (receivers) {
            this.pipe("nova/ocean_render.slang", "receivers", true, rays?.rayDefines).dispatchThreads({
                scene: this.causticScene!, frame: ctx.frameBuffer, ocean: this.params!, causticMap: this.causticMap!, linearDepth: ctx.linearDepth(), env: ctx.env,
                samp: this.sampler!, output: receivers.uav, size: [input.width, input.height],
            }, [input.width, input.height]);
        }
        const output = ctx.acquire(input.width, input.height);
        const ripple = this.impulses.length > 0;
        const defines = ripple ? [...(rays?.rayDefines ?? []), "NOVA_OCEAN_IMPULSES"] : rays?.rayDefines;
        this.pipe("nova/ocean_render.slang", "main", shadeReceivers, defines).dispatchThreads({
            ...(shadeReceivers ? { scene: this.causticScene!, causticMap: this.causticMap! } : {}),
            frame: ctx.frameBuffer, ocean: this.params!, disp0: c0.disp, disp1: c1.disp, slope0: c0.slope, slope1: c1.slope, linearDepth: ctx.linearDepth(),
            input, output: output.uav, exposureState: ctx.exposure, env: ctx.env, samp: this.sampler!, size: [input.width, input.height],
        }, [input.width, input.height]);
        if (receivers) ctx.release(receivers);
        return output;
    }

    dispose(): void {
        for (const c of this.cascades) for (const t of [c.h0, c.specA, c.specB, c.tmpA, c.tmpB, c.disp, c.slope]) t.dispose();
        this.cascades = [];
        this.lastFrame = -1;
        this.params?.dispose();
        this.causticMap?.dispose();
        this.causticMap = null;
        this.causticFlux?.dispose();
        this.causticFlux = null;
        this.causticScene?.dispose();
        this.causticScene = null;
        this.sampler?.dispose();
        for (const p of this.pipes.values()) p.dispose();
        this.pipes.clear();
    }
}
