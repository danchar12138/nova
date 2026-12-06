// GPU gas simulation and volume rendering (PLAN 12.15, P12): smoke, fire and explosions as an Eulerian fluid on a dense 3D grid (stable fluids:
// buoyancy, emitters, semi-Lagrangian advection, Jacobi pressure projection, combustion of fuel) inside a world space box, ray marched in
// `renderer.effects` (fire emits blackbody-like light, smoke scatters the sun and the sky). This is the engine's own dense grid volume: the NanoVDB
// library is not used (ADR 0015); `loadDensity()` fills the grid from your own data for static volumes. Shaders: nova/gas_sim, nova/gas_render.
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
} from "../gpu";
import { PostEffect, type PostContext } from "../render/post";

const MAX_EMITTERS = 8;
const EMITTER_FLOATS = 16;

/** A source of smoke, heat and fuel in a {@link GasSimulation}. */
export interface GasEmitter {
    /** World position and radius, meters. */
    position: [number, number, number];
    radius: number;
    /** Smoke density added per second at the center. */
    smoke?: number;
    /** Temperature of the emitted gas 0..1 (hot gas glows and rises; above ~0.3 fuel burns). */
    temperature?: number;
    /** Fuel added per second (burns into heat and smoke). */
    fuel?: number;
    /** Velocity pushed into the cells, m/s. */
    velocity?: [number, number, number];
    enabled?: boolean;
    /** Seconds after which the emitter switches itself off (undefined: forever). */
    duration?: number;
}

/** Options of a {@link GasSimulation}. */
export interface GasOptions {
    name?: string;
    /** Center of the cubic box in the world and its side length, meters. Default (0, 3, 0), 6. */
    position?: [number, number, number];
    size?: number;
    /** Cells per side of the cube. Default 96. */
    resolution?: number;
}

/**
 * A gas simulation (smoke / fire / explosion) with its renderer. Add it to `renderer.effects`.
 *
 * @example
 * const fire = new GasSimulation({ position: [0, 3, 0], size: [4, 6, 4] });
 * fire.addEmitter({ position: [0, 0.4, 0], radius: 0.5, smoke: 2, temperature: 1, fuel: 3 });
 * renderer.effects.add(fire);
 */
export class GasSimulation extends PostEffect {
    readonly name: string;
    /** Center and side length of the cubic box, meters. */
    position: [number, number, number];
    size: number;
    readonly resolution: number;
    readonly emitters: GasEmitter[] = [];
    /** Acceleration per unit of temperature (up), and per unit of smoke density (down), m/s^2. */
    buoyancy = 14;
    weight = 0.5;
    /** Noise stirring the flow, m/s^2 and its scale (1/m). */
    turbulence = 6;
    turbulenceScale = 0.9;
    /** Smoke decay and cooling, 1/s. */
    dissipation = 0.25;
    cooling = 1.1;
    /** Fuel burn per second and the heat it releases. */
    burnRate = 4;
    heatGain = 0.9;
    /** Velocity damping, 1/s. */
    velocityDamping = 0.15;
    /** Pressure solver iterations. */
    iterations = 18;
    /** Extinction of smoke at density 1 (1/m), color of the smoke (albedo), brightness of fire at temperature 1 (scene radiance). */
    extinction = 2.5;
    smokeColor: [number, number, number] = [0.28, 0.27, 0.26];
    fireBrightness = 10;
    /** Opacity of the burning gas and of unburned fuel. */
    fireExtinction = 3;
    fuelOpacity = 0.4;
    /** Temperature below which the gas does not glow. */
    glowThreshold = 0.25;
    /** Multipliers of the sun light and ambient light the smoke scatters, and of the self shadow strength. */
    sunScale = 1;
    ambientScale = 1;
    shadowScale = 1.2;
    /** View ray steps. */
    steps = 72;
    /** Simulation speed (0 pauses). */
    timeScale = 1;
    /** Largest simulation step, seconds. */
    maxStep = 1 / 30;

    private readonly born = new WeakMap<GasEmitter, number>();
    private tex: { spareR: GpuTexture; spareW: GpuTexture; velA: GpuTexture; velB: GpuTexture; scalarA: GpuTexture; scalarB: GpuTexture; pressA: GpuTexture; pressB: GpuTexture; div: GpuTexture } | null = null;
    private emitterBuffer: GpuBuffer | null = null;
    private renderParams: GpuBuffer | null = null;
    private sampler: GpuSampler | null = null;
    private pipes = new Map<string, ComputePipeline>();
    private readonly emitterStore = new Float32Array(MAX_EMITTERS * EMITTER_FLOATS);
    private readonly renderStore = new Float32Array(24);
    private clock = 0;
    private lastFrame = -1;
    private needsClear = true;

    constructor(options: GasOptions = {}) {
        super();
        this.name = options.name ?? "gas";
        this.position = [...(options.position ?? [0, 3, 0])] as [number, number, number];
        this.size = options.size ?? 6;
        this.resolution = Math.max(16, Math.min(160, Math.floor(options.resolution ?? 96)));
    }

    /** Adds a source; returns it so that its fields can be changed later. */
    addEmitter(emitter: GasEmitter): GasEmitter {
        if (this.emitters.length >= MAX_EMITTERS) throw new Error(`a gas simulation has at most ${MAX_EMITTERS} emitters`);
        this.emitters.push(emitter);
        return emitter;
    }

    /** An explosion: a ball of hot fuel with an upward push for `seconds` (the emitter switches itself off afterwards). */
    explode(position: [number, number, number], radius = 0.8, seconds = 0.25, power = 1): GasEmitter {
        return this.addEmitter({ position, radius, smoke: 30 * power, temperature: 1, fuel: 120 * power, velocity: [0, 4 * power, 0], duration: seconds });
    }

    /** Fills the smoke density from your own data (x fastest, then y, then z; `resolution`^3 values 0..1), e.g. a baked cloud or a scan. */
    loadDensity(values: Float32Array): void {
        const n = this.resolution;
        if (values.length !== n * n * n) throw new Error(`loadDensity: expected ${n * n * n} values`);
        this.ensure();
        const data = new Float32Array(n * n * n * 4);
        for (let i = 0; i < values.length; i++) data[i * 4] = values[i]!;
        // Half floats are not writable from TS here; upload through a float conversion.
        const half = new Uint16Array(data.length);
        for (let i = 0; i < data.length; i++) half[i] = toHalf(data[i]!);
        this.tex!.scalarA.write(half);
    }

    private pipe(file: string, entry: string): ComputePipeline {
        const key = `${file}:${entry}`;
        let p = this.pipes.get(key);
        if (!p) { p = createComputePipeline({ file, entry, name: `nova ${file.replace("nova/", "").replace(".slang", "")} ${entry}` }); this.pipes.set(key, p); }
        return p;
    }

    private ensure(): void {
        if (this.tex) return;
        const n = this.resolution;
        const usage = TextureUsage.Storage | TextureUsage.Sampled;
        const make = (name: string): GpuTexture => createTexture({ width: n, height: n, depth: n, format: "rgba16float", usage, name: `nova gas ${name}` });
        this.tex = { spareR: make("spare read"), spareW: make("spare write"), velA: make("vel A"), velB: make("vel B"), scalarA: make("scalar A"), scalarB: make("scalar B"), pressA: make("pressure A"), pressB: make("pressure B"), div: make("divergence") };
        this.emitterBuffer = createBuffer({ size: MAX_EMITTERS * EMITTER_FLOATS * 4, stride: EMITTER_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova gas emitters" });
        this.renderParams = createBuffer({ size: 24 * 4, stride: 24 * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova gas render params" });
        this.sampler = createSampler({ filter: "linear", address: "clamp", name: "nova gas sampler" });
    }

    /** Meters per cell. */
    private get cell(): number {
        return this.size / this.resolution;
    }

    private step(dt: number): void {
        const t = this.tex!;
        const n = this.resolution;
        const cell = this.cell;
        const lo: [number, number, number] = [this.position[0] - this.size / 2, this.position[1] - this.size / 2, this.position[2] - this.size / 2];
        const store = this.emitterStore;
        store.fill(0);
        let count = 0;
        for (const e of this.emitters) {
            if (e.enabled === false) continue;
            if (!this.born.has(e)) this.born.set(e, this.clock);
            if (e.duration !== undefined && this.clock > this.born.get(e)! + e.duration) continue;
            if (count >= MAX_EMITTERS) break;
            const o = count * EMITTER_FLOATS;
            store.set([(e.position[0] - lo[0]) / cell, (e.position[1] - lo[1]) / cell, (e.position[2] - lo[2]) / cell, Math.max(e.radius / cell, 1)], o);
            store.set([e.smoke ?? 1, e.temperature ?? 0, e.fuel ?? 0, 1], o + 4);
            store.set([...(e.velocity ?? [0, 0, 0]), 0], o + 8);
            count++;
        }
        this.emitterBuffer!.write(store);
        const base = {
            emitters: this.emitterBuffer!, samp: this.sampler!, n, emitterCount: count, dt, cell, time: this.clock, buoyancy: this.buoyancy, weight: this.weight, turbulence: this.turbulence,
            turbulenceScale: this.turbulenceScale, dissipation: this.dissipation, cooling: this.cooling, burnRate: this.burnRate, heatGain: this.heatGain, velocityDamping: this.velocityDamping,
        };
        const dims: [number, number, number] = [n, n, n];
        const run = (entry: string, extra: Record<string, unknown>): void => {
            // Every entry shares the parameter block: unused textures point at a scratch texture.
            this.pipe("nova/gas_sim.slang", entry).dispatchThreads({ inA: t.spareR, inB: t.spareR, outA: t.spareW.uav, rwA: t.spareW.uav, rwB: t.spareW.uav, ...base, ...extra }, dims);
        };
        if (this.needsClear) {
            for (const tex of [t.velA, t.velB, t.scalarA, t.scalarB, t.pressA, t.pressB, t.div]) run("clear", { outA: tex.uav });
            this.needsClear = false;
        }
        run("inject", { rwA: t.velA.uav, rwB: t.scalarA.uav });
        run("advectVel", { inA: t.velA, outA: t.velB.uav });
        run("divergence", { inA: t.velB, outA: t.div.uav });
        let a = t.pressA, b = t.pressB;
        for (let i = 0; i < this.iterations; i++) {
            run("jacobi", { inA: a, inB: t.div, outA: b.uav });
            [a, b] = [b, a];
        }
        run("project", { inA: a, inB: t.velB, outA: t.velA.uav });
        run("advectScalar", { inA: t.scalarA, inB: t.velA, outA: t.scalarB.uav });
        [t.scalarA, t.scalarB] = [t.scalarB, t.scalarA];
        [t.pressA, t.pressB] = [a, b];
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (!ctx.perspective) return input;
        this.ensure();
        if (ctx.frame !== this.lastFrame) {
            this.lastFrame = ctx.frame;
            const dt = Math.min(Math.max(ctx.deltaTime, 0), 0.1) * this.timeScale;
            if (dt > 0) {
                // Substeps keep the advection stable on long frames.
                const steps = Math.max(1, Math.ceil(dt / this.maxStep));
                for (let i = 0; i < steps; i++) { this.clock += dt / steps; this.step(dt / steps); }
            }
        }
        const s = this.renderStore;
        const n = this.resolution;
        const cubeLo: [number, number, number] = [this.position[0] - this.size / 2, this.position[1] - this.size / 2, this.position[2] - this.size / 2];
        s.set([cubeLo[0], cubeLo[1], cubeLo[2], this.extinction], 0);
        s.set([this.size, this.size, this.size, n], 4);
        s.set([...this.smokeColor, this.fireBrightness], 8);
        s.set([ctx.focal[0], ctx.focal[1], 1, this.steps], 12);
        s.set([this.sunScale, this.ambientScale, this.shadowScale, this.fireExtinction], 16);
        s.set([this.fuelOpacity, this.glowThreshold, 0, 0], 20);
        this.renderParams!.write(s);
        const output = ctx.acquire(input.width, input.height);
        this.pipe("nova/gas_render.slang", "main").dispatchThreads({
            frame: ctx.frameBuffer, gas: this.renderParams!, scalar: this.tex!.scalarA, linearDepth: ctx.linearDepth(), input, output: output.uav,
            exposureState: ctx.exposure, env: ctx.env, samp: this.sampler!, size: [input.width, input.height],
        }, [input.width, input.height]);
        return output;
    }

    dispose(): void {
        if (this.tex) for (const t of Object.values(this.tex)) t.dispose();
        this.tex = null;
        this.emitterBuffer?.dispose();
        this.renderParams?.dispose();
        this.sampler?.dispose();
        for (const p of this.pipes.values()) p.dispose();
        this.pipes.clear();
    }
}

function toHalf(v: number): number {
    const f = new Float32Array([v]);
    const x = new Uint32Array(f.buffer)[0]!;
    const sign = (x >>> 16) & 0x8000;
    let exp = ((x >>> 23) & 0xff) - 127 + 15;
    let man = (x >>> 13) & 0x3ff;
    if (exp <= 0) { exp = 0; man = 0; } else if (exp >= 31) { exp = 31; man = 0; }
    return sign | (exp << 10) | man;
}
