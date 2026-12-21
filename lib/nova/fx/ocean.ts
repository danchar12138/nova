import { BUILTIN_MATERIAL_DEFINES } from "../render/material-defines";
// FFT ocean (PLAN 12.15, P12): two cascades of Tessendorf's Phillips spectrum evolved in time and inverse transformed on the GPU every frame
// (displacement, slopes, foam from the Jacobian), drawn by a PostEffect that ray marches the height field in `renderer.effects` (works in every
// render mode, no ocean mesh). Shading: Fresnel sky reflection and sun glint, refraction with depth absorption of whatever is behind the water,
// shallow water, shore foam, caustics, and an underwater view when the camera is below the surface. Shaders: nova/ocean_fft, nova/ocean_render.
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

/** Ocean settings. */
export class Ocean extends PostEffect {
    readonly name = "ocean";
    /** Height of the mean sea level (y), meters. */
    seaLevel = 0;
    /** Wind speed (m/s) and direction (degrees from +x toward +z) that raise the waves. */
    windSpeed = 12;
    windDirection = 30;
    /** Multiplier of the wave height and slope (1 = what the wind speed gives). */
    waveScale = 1;
    /** Horizontal choppiness (sharper crests), 0..2. */
    choppy = 1.1;
    /** Size of the two wave patches, meters (they repeat after this distance; the small one adds detail). */
    patchSize: [number, number] = [260, 37];
    /** Water depth for the wave speed (deep water: 500). */
    depth = 500;
    /** Random seed of the wave spectrum. */
    seed = 7;
    /** Absorption of light in the water, 1/m per color channel (clear ocean: red goes first). */
    absorption: [number, number, number] = [0.32, 0.055, 0.03];
    /** Color of the light scattered back by the water body (linear), and the strength of the glow through crests. */
    scatterColor: [number, number, number] = [0.02, 0.2, 0.22];
    subsurface = 1;
    /** Foam amount from breaking waves, the depth along shores where foam forms (m), foam brightness. */
    foam = 1.6;
    foamThreshold = 0.82;
    foamDecay = 0.9;
    shoreFoamDepth = 0.8;
    foamBrightness = 0.8;
    /** Depth over which waves flatten toward the shore (m). */
    shallowDepth = 2.5;
    /**
     * Strength of the direct solar transmission correction on underwater receivers (0 disables it, 1 is physical strength).
     * FFT waves focus sunlight with Fresnel loss and absorption. Geometry queries preserve the receiver BRDF and indirect/emissive light.
     * Without ray query shading resources, `causticsScale` controls the fallback procedural pattern in 1/m.
     */
    caustics = 1;
    causticsScale = 0.45;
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
     * lifetime in wave seconds. Keeps the most recent 16 impulses. Does not change physics or photon caustics.
     * @example ocean.disturb(0, 1, 0.04, 0.3, 1.5, 2);
     */
    disturb(x: number, z: number, amplitude: number, width: number, speed: number, lifetime: number): void {
        if (![x, z, amplitude, width, speed, lifetime].every(Number.isFinite) || width <= 0 || speed < 0 || lifetime <= 0) {
            throw new RangeError("invalid ocean disturbance");
        }
        this.impulses.push([x, z, amplitude, this.clock, width, speed, lifetime, 0]);
        if (this.impulses.length > MAX_IMPULSES) this.impulses.shift();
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
        this.causticMap = createTexture({ width: N, height: N, depth: CAUSTIC_DEPTHS, format: "r16float", usage, name: "nova ocean caustics" });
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

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (!ctx.perspective) return input;
        this.ensure();
        const dt = ctx.frame !== this.lastFrame ? Math.min(Math.max(ctx.deltaTime, 0), 0.1) * this.timeScale : 0;
        if (ctx.frame !== this.lastFrame) { this.clock += dt; this.lastFrame = ctx.frame; }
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
        const [c0, c1] = this.cascades as [Cascade, Cascade];
        const rays = this.caustics > 0 ? ctx.rayScene?.() : null;
        const shadeReceivers = !!(rays?.dfg && rays.linearClamp);
        let receivers: GpuTexture | null = null;
        if (rays?.dfg && rays.linearClamp) {
            this.causticScene ??= createBuffer({ size: 32, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova ocean receiver scene" });
            receivers = ctx.acquire(input.width, input.height);
            this.sceneIndices.set([rays.tlas.srvIndex, rays.instances.srvIndex, rays.materials.srvIndex, rays.dfg.srvIndex, rays.linearClamp.index, rays.shadow?.srvIndex ?? 0xffffffff,
                (rays.rayTracedSun ? 1 : 0) | (rays.pathTraced ? 2 : 0), receivers.srvIndex]);
            this.causticScene.write(this.sceneIndices);
        }
        if (this.caustics > 0) {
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
        s.set([this.shoreFoamDepth, this.shallowDepth, this.caustics, this.causticsScale], 16);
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
            ...(shadeReceivers ? { scene: this.causticScene! } : {}),
            frame: ctx.frameBuffer, ocean: this.params!, disp0: c0.disp, disp1: c1.disp, slope0: c0.slope, slope1: c1.slope, linearDepth: ctx.linearDepth(),
            causticMap: this.causticMap!, input, output: output.uav, exposureState: ctx.exposure, env: ctx.env, samp: this.sampler!, size: [input.width, input.height],
        }, [input.width, input.height]);
        if (receivers) ctx.release(receivers);   // back to the stack's pool (it was acquired every frame and never returned: 2c63bc4 leaked a texture per frame)
        return output;
    }

    dispose(): void {
        for (const c of this.cascades) for (const t of [c.h0, c.specA, c.specB, c.tmpA, c.tmpB, c.disp, c.slope]) t.dispose();
        this.cascades = [];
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
