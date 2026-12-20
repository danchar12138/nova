// GPU gas simulation and volume rendering (PLAN 12.15, P12): smoke, fire and explosions as an Eulerian fluid on a dense 3D grid (stable fluids:
// buoyancy, emitters, semi-Lagrangian advection, Jacobi pressure projection, combustion of fuel) inside a world space box, ray marched in
// `renderer.effects` (fire emits blackbody-like light, smoke scatters the sun and the sky). This is the engine's own dense grid volume: the NanoVDB
// library is not used (ADR 0015); `loadDensity()` fills the grid from your own data for static volumes. Shaders: nova/gas_sim, nova/gas_render.
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
} from "../gpu";
import { packFiniteHalf } from "../math/half";
import { NovaError } from "../errors";
import { PostEffect, type PostContext } from "../render/post";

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
    /** Cells per side of the cube, integer 16..160. Default 96. Invalid requests throw rather than changing the grid. */
    resolution?: number;
}

/**
 * A gas simulation (smoke / fire / explosion) with its renderer. Add it to `renderer.effects`.
 *
 * @example
 * const fire = new GasSimulation({ position: [0, 3, 0], size: 6 });
 * fire.addEmitter({ position: [0, 0.4, 0], radius: 0.5, smoke: 2, temperature: 1, fuel: 3 });
 * renderer.effects.add(fire);
 */
export class GasSimulation extends PostEffect {
    readonly name: string;
    /** Center and side length of the cubic box, meters. */
    position: [number, number, number];
    size: number;
    readonly resolution: number;
    /** Project sources. Upload capacity grows on demand; simulation cost scales with active sources per voxel. */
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
    /** View ray steps in the clipped segment for a perspective or orthographic camera (positive integer, shader int32). */
    steps = 72;
    /** Simulation speed (0 pauses). */
    timeScale = 1;
    /** Largest simulation step, seconds. */
    maxStep = 1 / 30;

    private born = new WeakMap<GasEmitter, number>();
    private scalar: GpuTexture | null = null;
    private tex: { spareR: GpuTexture; spareW: GpuTexture; velA: GpuTexture; velB: GpuTexture; scalarB: GpuTexture; pressA: GpuTexture; pressB: GpuTexture; div: GpuTexture } | null = null;
    private emitterBuffer: GpuBuffer | null = null;
    private renderParams: GpuBuffer | null = null;
    private sampler: GpuSampler | null = null;
    private pipes = new Map<string, ComputePipeline>();
    private emitterStore = new Float32Array(0);
    private readonly renderStore = new Float32Array(24);
    private clock = 0;
    private lastFrame = -1;
    private needsClear = true;
    private hasDensity = false;

    constructor(options: GasOptions = {}) {
        super();
        this.name = options.name ?? "gas";
        this.position = [...(options.position ?? [0, 3, 0])] as [number, number, number];
        this.size = options.size ?? 6;
        this.resolution = options.resolution ?? 96;
        if (!Number.isInteger(this.resolution) || this.resolution < 16 || this.resolution > 160)
            throw new NovaError("NV-GPU-0007", `GasSimulation resolution must be an integer 16..160, received ${this.resolution}`);
    }

    /** Adds a source; returns it so that its fields can be changed later. */
    addEmitter(emitter: GasEmitter): GasEmitter {
        this.emitters.push(emitter);
        return emitter;
    }

    /** An explosion: a ball of hot fuel with an upward push for `seconds` (the emitter switches itself off afterwards). */
    explode(position: [number, number, number], radius = 0.8, seconds = 0.25, power = 1): GasEmitter {
        return this.addEmitter({ position, radius, smoke: 30 * power, temperature: 1, fuel: 120 * power, velocity: [0, 4 * power, 0], duration: seconds });
    }

    /** Replaces smoke density and zeroes heat and fuel. X fastest, then Y, then Z; resolution³ finite values in [0, 65504] (unitless).
     * Set timeScale to 0 for a static volume; the next simulation step starts from the uploaded density.
     * @example
     * const gas = new GasSimulation({ resolution: 32 });
     * gas.timeScale = 0;
     * gas.loadDensity(new Float32Array(32 ** 3).fill(0.25));
     * renderer.effects.add(gas);
     */
    loadDensity(values: Float32Array): void {
        const n = this.resolution;
        if (values.length !== n * n * n) throw new NovaError("NV-GPU-0007", `loadDensity: expected ${n * n * n} values`);
        const half = new Uint16Array(values.length * 4);
        for (let i = 0; i < values.length; i++) {
            const value = values[i]!;
            if (!(value >= 0 && value <= 65504)) throw new NovaError("NV-GPU-0007", `loadDensity: value ${i} must be in [0, 65504]`);
            half[i * 4] = packFiniteHalf(value);
        }
        this.scalar ??= this.volume("scalar A");
        this.scalar.write(half);
        this.hasDensity = true;
    }

    private pipe(file: string, entry: string, orthographic = false): ComputePipeline {
        const key = `${file}:${entry}:${orthographic}`;
        let p = this.pipes.get(key);
        if (!p) { p = createComputePipeline({ file, entry, defines: orthographic ? ["NOVA_GAS_ORTHOGRAPHIC"] : [], name: `nova ${file.replace("nova/", "").replace(".slang", "")} ${entry}` }); this.pipes.set(key, p); }
        return p;
    }

    private volume(name: string, n = this.resolution): GpuTexture {
        return createTexture({ width: n, height: n, depth: n, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled | TextureUsage.CopyDst, name: `nova gas ${name}` });
    }

    private ensureSimulation(): void {
        if (this.tex) return;
        const allocated: GpuTexture[] = [];
        const make = (name: string, n = this.resolution) => {
            const volume = this.volume(name, n);
            allocated.push(volume);
            return volume;
        };
        try {
            const scalar = this.scalar ?? make("scalar A");
            // Unused parameter slots require valid 3D views, not full simulation grids.
            const tex = { spareR: make("spare read", 2), spareW: make("spare write", 2), velA: make("vel A"), velB: make("vel B"),
                scalarB: make("scalar B"), pressA: make("pressure A"), pressB: make("pressure B"), div: make("divergence") };
            this.scalar = scalar;
            this.tex = tex;
        } catch (error) {
            for (const texture of allocated) texture.dispose();
            throw error;
        }
    }

    // Grow outside the substep loop. Even an empty source list needs a valid view for the dispatch.
    private ensureEmitters(): void {
        const count = Math.max(1, this.emitters.length);
        if (this.emitterBuffer && this.emitterStore.length >= count * EMITTER_FLOATS) return;
        const capacity = 2 ** Math.ceil(Math.log2(count));
        if (capacity * EMITTER_FLOATS * 4 > 0xffffffff) throw new NovaError("NV-GPU-0007", "gas emitter buffer exceeds uint32 bytes");
        const store = new Float32Array(capacity * EMITTER_FLOATS);
        const buffer = createBuffer({ size: store.byteLength, stride: EMITTER_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova gas emitters" });
        this.emitterBuffer?.dispose();
        this.emitterBuffer = buffer;
        this.emitterStore = store;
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
        let count = 0;
        for (const e of this.emitters) {
            if (e.enabled === false) continue;
            if (!this.born.has(e)) this.born.set(e, this.clock);
            if (e.duration !== undefined && this.clock > this.born.get(e)! + e.duration) continue;
            const o = count * EMITTER_FLOATS;
            store.set([(e.position[0] - lo[0]) / cell, (e.position[1] - lo[1]) / cell, (e.position[2] - lo[2]) / cell, Math.max(e.radius / cell, 1)], o);
            store.set([e.smoke ?? 1, e.temperature ?? 0, e.fuel ?? 0, 1], o + 4);
            store.set([...(e.velocity ?? [0, 0, 0]), 0], o + 8);
            count++;
        }
        if (count) this.emitterBuffer!.write(store.subarray(0, count * EMITTER_FLOATS));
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
            // clear writes all three outputs. Only the velocity, pressure and scalar inputs need initial values;
            // the other grids are written in full before any read. Never clear an uploaded scalar field.
            run("clear", { rwA: t.velA.uav, rwB: t.pressA.uav, outA: (this.hasDensity ? t.scalarB : this.scalar!).uav });
            this.needsClear = false;
        }
        run("inject", { rwA: t.velA.uav, rwB: this.scalar!.uav });
        run("advectVel", { inA: t.velA, outA: t.velB.uav });
        run("divergence", { inA: t.velB, outA: t.div.uav });
        let a = t.pressA, b = t.pressB;
        for (let i = 0; i < this.iterations; i++) {
            run("jacobi", { inA: a, inB: t.div, outA: b.uav });
            [a, b] = [b, a];
        }
        run("project", { inA: a, inB: t.velB, outA: t.velA.uav });
        run("advectScalar", { inA: this.scalar!, inB: t.velA, outA: t.scalarB.uav });
        [this.scalar, t.scalarB] = [t.scalarB, this.scalar!];
        this.hasDensity = true;
        [t.pressA, t.pressB] = [a, b];
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (!Number.isFinite(this.timeScale) || this.timeScale < 0 || !Number.isFinite(this.maxStep) || this.maxStep <= 0 ||
            !Number.isSafeInteger(this.iterations) || this.iterations < 0 || !Number.isSafeInteger(this.steps) || this.steps <= 0 || this.steps > 0x7fffffff || Math.fround(this.steps) !== this.steps ||
            !Number.isFinite(this.size) || this.size <= 0) throw new NovaError("NV-GPU-0007", "gas requires positive size, steps and maxStep, nonnegative timeScale and whole iteration counts");
        for (const v of [this.extinction, this.fireExtinction, this.fuelOpacity, this.shadowScale]) {
            if (typeof v !== "number" || v < 0 || !Number.isFinite(Math.fround(v))) {
                throw new NovaError("NV-GPU-0007", "gas extinction and opacity scales must be nonnegative finite float32 values");
            }
        }
        const dt = ctx.frame === this.lastFrame ? 0 : Math.min(Math.max(ctx.deltaTime, 0), 0.1) * this.timeScale;
        if (!this.hasDensity && dt === 0) return input;
        this.sampler ??= createSampler({ filter: "linear", address: "clamp", name: "nova gas sampler" });
        if (dt > 0) {
            const steps = Math.max(1, Math.ceil(dt / this.maxStep));
            if (!Number.isSafeInteger(steps)) throw new NovaError("NV-GPU-0007", "gas substep count exceeds the integer range");
            this.ensureEmitters();
            this.ensureSimulation();
            for (let i = 0; i < steps; i++) { this.clock += dt / steps; this.step(dt / steps); }
        }
        this.lastFrame = ctx.frame;
        this.renderParams ??= createBuffer({ size: 24 * 4, stride: 24 * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova gas render params" });
        const s = this.renderStore;
        const n = this.resolution;
        const cubeLo: [number, number, number] = [this.position[0] - this.size / 2, this.position[1] - this.size / 2, this.position[2] - this.size / 2];
        s.set([cubeLo[0], cubeLo[1], cubeLo[2], this.extinction], 0);
        s.set([this.size, this.size, this.size, n], 4);
        s.set([...this.smokeColor, this.fireBrightness], 8);
        s.set([ctx.focal[0], ctx.focal[1], 0, this.steps], 12);
        s.set([this.sunScale, this.ambientScale, this.shadowScale, this.fireExtinction], 16);
        s.set([this.fuelOpacity, this.glowThreshold, 0, 0], 20);
        this.renderParams!.write(s);
        const output = ctx.acquire(input.width, input.height);
        this.pipe("nova/gas_render.slang", "main", !ctx.perspective).dispatchThreads({
            frame: ctx.frameBuffer, gas: this.renderParams!, scalar: this.scalar!, linearDepth: ctx.linearDepth(), input, output: output.uav,
            exposureState: ctx.exposure, env: ctx.env, samp: this.sampler!, size: [input.width, input.height],
        }, [input.width, input.height]);
        return output;
    }

    dispose(): void {
        if (this.tex) for (const t of Object.values(this.tex)) t.dispose();
        this.tex = null;
        this.scalar?.dispose(); this.scalar = null;
        this.hasDensity = false; this.needsClear = true;
        this.lastFrame = -1; this.clock = 0; this.born = new WeakMap();
        this.emitterBuffer?.dispose();
        this.renderParams?.dispose();
        this.sampler?.dispose();
        this.emitterStore = new Float32Array(0);
        this.emitterBuffer = null; this.renderParams = null; this.sampler = null;
        for (const p of this.pipes.values()) p.dispose();
        this.pipes.clear();
    }
}
