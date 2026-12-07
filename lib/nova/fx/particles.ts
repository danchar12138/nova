// GPU particle system (PLAN 12.15, P12). A ParticleSystem owns a ring pool of particles on the GPU (48 bytes each) and three compute stages:
// emit (initialize new particles), update (forces, drag, turbulence, wind, collisions with a ground plane, spheres and the depth buffer) and
// render (every live particle is splatted into an additive accumulation buffer, depth tested against the scene, then applied to the scene color).
// Each stage is a Slang shader sharing one parameter block (lib/shaders/nova/particledata.slang), and any of them can be replaced by a project
// shader (`shaders` option) to change how particles are born, move or look. The system is a PostEffect: `renderer.effects.add(system)`.
// It works in every render mode except the converged reference mode (particles are screen space and are not traced).
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuTexture, createBuffer, createComputePipeline,
} from "../gpu";
import { PostEffect, type PostContext } from "../render/post";

const PARTICLE_BYTES = 48;
const SETTINGS_FLOATS = 96;
/** Mirror of kBigSplatRadius in particle_render.slang: sprites above this radius (pixels) are splatted by `splatBig`. */
const BIG_SPLAT_RADIUS = 12;

type Vec3 = readonly [number, number, number];
type Vec4 = readonly [number, number, number, number];

/** Options of a {@link ParticleSystem}. */
export interface ParticleOptions {
    /** Name of the effect in `renderer.effects`. Default "particles". */
    name?: string;
    /** Pool size: the most particles alive at once (the oldest are overwritten when more are emitted). Default 100000. */
    capacity?: number;
    /** Particles emitted per second. Default 100. */
    rate?: number;
    /** Emitter shape: "point", "sphere" (volume, radius `size[0]`), "box" (half extents `size`), "disc" (xz plane, radius `size[0]`). Default "point". */
    shape?: "point" | "sphere" | "box" | "disc";
    /** Emitter center, world space. Default (0, 0, 0). */
    position?: Vec3;
    /** Half extents (box) or radius in the first element (sphere, disc), meters. Default (0.5, 0.5, 0.5). */
    size?: Vec3;
    /** Emission axis (need not be unit). Default (0, 1, 0). */
    direction?: Vec3;
    /** Half angle of the cone the velocities spread in, degrees (180 = every direction). Default 15. */
    spread?: number;
    /** Initial speed range, m/s. Default [1, 2]. */
    speed?: readonly [number, number];
    /** Lifetime range, seconds. Default [1, 2]. */
    lifetime?: readonly [number, number];
    /** Size (diameter) at birth and at death, meters, and the random variation in 0..1. Default 0.1, 0.1, 0. */
    sizeStart?: number;
    sizeEnd?: number;
    sizeRandom?: number;
    /** Rotation speed of the sprite, rad/s (stored for custom stages; the built-in splat is round). */
    spin?: number;
    /** Radiance (scene units, before exposure) and opacity (optical depth at the center of the splat) at birth and at death. Default white, opacity 1 to 0. */
    colorStart?: Vec4;
    colorEnd?: Vec4;
    /** Acceleration, m/s^2. Default (0, -9.81, 0). */
    gravity?: Vec3;
    /** Velocity decay, 1/s. Default 0. */
    drag?: number;
    /** Noise force: strength m/s^2, scale 1/m, speed (scroll of the field). */
    turbulence?: { strength: number; scale?: number; speed?: number };
    /** Upward acceleration added on top of gravity (smoke, fire), m/s^2. */
    buoyancy?: number;
    /** Wind: particles are dragged toward this velocity with the given weight (1/s). */
    wind?: { velocity: Vec3; weight?: number };
    /** Collisions. `ground`: height of a plane; `spheres`: up to 4 (x, y, z, radius); `depth`: bounce off the visible scene surfaces (thickness in meters, default 0.5). */
    collision?: {
        ground?: number;
        spheres?: readonly Vec4[];
        depth?: boolean | number;
        restitution?: number;
        friction?: number;
        /** Particles die when they hit something (rain). */
        kill?: boolean;
    };
    /** Draw each particle as a streak along its velocity: seconds of travel drawn (rain, sparks). 0 = round sprites. Default 0. */
    streak?: number;
    /** The particle color is an albedo lit by the sun and the sky (smoke, dust) instead of a radiance (fire, sparks). Default false. */
    lit?: boolean;
    /** Distance over which particles fade where they meet scene geometry, meters. Default 0.3. */
    softDistance?: number;
    /** Multiplier of the radiance. Default 1. */
    brightness?: number;
    /** Largest splat radius, pixels. Default 12. */
    maxRadius?: number;
    /** Fraction of the lifetime over which a new particle fades in. Default 0.05. */
    fadeIn?: number;
    /** Replacement Slang files (relative to the project's shaders/ directory) for the built-in stages. See lib/shaders/nova/particledata.slang. */
    shaders?: { emit?: string; update?: string; render?: string };
    /** Four free vectors passed to custom stages (`ParticleSettings.user`). */
    user?: readonly Vec4[];
    /** Random seed of the emission. Default 1. */
    seed?: number;
}

/** Shared splat accumulation buffers, one per target size (the resolve pass clears them again, so systems can take turns). */
const accumulation = new Map<string, { buffer: GpuBuffer; users: number }>();

function acquireAccum(width: number, height: number): GpuBuffer {
    const key = `${width}x${height}`;
    let entry = accumulation.get(key);
    if (!entry) {
        const buffer = createBuffer({ size: width * height * 16, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `nova particle accum ${key}` });
        buffer.write(new Uint32Array(width * height * 4));
        entry = { buffer, users: 0 };
        accumulation.set(key, entry);
    }
    entry.users++;
    return entry.buffer;
}

function releaseAccum(width: number, height: number): void {
    const key = `${width}x${height}`;
    const entry = accumulation.get(key);
    if (!entry || --entry.users > 0) return;
    entry.buffer.dispose();
    accumulation.delete(key);
}

let systemCounter = 0;

/**
 * A GPU particle system. Add it to `renderer.effects` (after the fog, which is where the sky and the fog are already applied):
 *
 * @example
 * const sparks = new ParticleSystem({ rate: 2000, position: [0, 1, 0], speed: [3, 6], spread: 40, lifetime: [0.5, 1.2], sizeStart: 0.03, sizeEnd: 0.01,
 *     colorStart: [8, 3, 0.6, 1], colorEnd: [1, 0.2, 0, 0], streak: 0.04, collision: { ground: 0, restitution: 0.4 } });
 * renderer.effects.add(sparks);
 */
export class ParticleSystem extends PostEffect {
    readonly name: string;
    /** Particles emitted per second (0 stops the emission; live particles finish their life). */
    rate: number;
    shape: "point" | "sphere" | "box" | "disc";
    position: [number, number, number];
    size: [number, number, number];
    direction: [number, number, number];
    /** Degrees. */
    spread: number;
    speed: [number, number];
    lifetime: [number, number];
    sizeStart: number;
    sizeEnd: number;
    sizeRandom: number;
    spin: number;
    colorStart: [number, number, number, number];
    colorEnd: [number, number, number, number];
    gravity: [number, number, number];
    drag: number;
    turbulence: { strength: number; scale: number; speed: number };
    buoyancy: number;
    wind: { velocity: [number, number, number]; weight: number };
    collision: { ground: number | null; spheres: Vec4[]; depth: number; restitution: number; friction: number; kill: boolean };
    streak: number;
    lit: boolean;
    softDistance: number;
    brightness: number;
    maxRadius: number;
    fadeIn: number;
    user: [number, number, number, number][];
    /** Simulation speed multiplier (0 pauses the simulation, particles keep drawing). */
    timeScale = 1;
    /** Upper bound of the simulation step, seconds (long frames are not integrated in one jump). */
    maxStep = 0.05;
    readonly capacity: number;
    private readonly seed: number;
    /** The Slang files of the three stages (the built-in ones start with "nova/"). */
    readonly shaderFiles: { emit: string; update: string; render: string };
    private pool: GpuBuffer | null = null;
    private readonly settingsBuffer: GpuBuffer;
    private readonly store = new Float32Array(SETTINGS_FLOATS);
    private emitPipeline: ComputePipeline | null = null;
    private updatePipeline: ComputePipeline | null = null;
    private renderPipeline: ComputePipeline | null = null;
    private resolvePipeline: ComputePipeline | null = null;
    private bigSplatPipeline: ComputePipeline | null = null;
    private clearPipeline: ComputePipeline | null = null;
    private accum: GpuBuffer | null = null;
    private accumKey = "";
    private cursor = 0;
    private carry = 0;
    private pendingBurst = 0;
    private elapsed = 0;
    private lastEmitTime = -1e9;
    private lastFrame = -1;
    /** Number of particles emitted since the system was created (for statistics). */
    emitted = 0;

    constructor(options: ParticleOptions = {}) {
        super();
        this.name = options.name ?? (systemCounter++ === 0 ? "particles" : `particles-${systemCounter - 1}`);
        this.capacity = Math.max(64, Math.floor(options.capacity ?? 100000));
        this.rate = options.rate ?? 100;
        this.shape = options.shape ?? "point";
        this.position = [...(options.position ?? [0, 0, 0])] as [number, number, number];
        this.size = [...(options.size ?? [0.5, 0.5, 0.5])] as [number, number, number];
        this.direction = [...(options.direction ?? [0, 1, 0])] as [number, number, number];
        this.spread = options.spread ?? 15;
        this.speed = [...(options.speed ?? [1, 2])] as [number, number];
        this.lifetime = [...(options.lifetime ?? [1, 2])] as [number, number];
        this.sizeStart = options.sizeStart ?? 0.1;
        this.sizeEnd = options.sizeEnd ?? this.sizeStart;
        this.sizeRandom = options.sizeRandom ?? 0;
        this.spin = options.spin ?? 0;
        this.colorStart = [...(options.colorStart ?? [1, 1, 1, 1])] as [number, number, number, number];
        this.colorEnd = [...(options.colorEnd ?? [this.colorStart[0], this.colorStart[1], this.colorStart[2], 0])] as [number, number, number, number];
        this.gravity = [...(options.gravity ?? [0, -9.81, 0])] as [number, number, number];
        this.drag = options.drag ?? 0;
        this.turbulence = { strength: options.turbulence?.strength ?? 0, scale: options.turbulence?.scale ?? 0.5, speed: options.turbulence?.speed ?? 0.5 };
        this.buoyancy = options.buoyancy ?? 0;
        this.wind = { velocity: [...(options.wind?.velocity ?? [0, 0, 0])] as [number, number, number], weight: options.wind?.weight ?? 0 };
        const c = options.collision;
        this.collision = {
            ground: c?.ground ?? null, spheres: [...(c?.spheres ?? [])], depth: c?.depth === true ? 0.5 : c?.depth === false || c?.depth === undefined ? 0 : c.depth,
            restitution: c?.restitution ?? 0.3, friction: c?.friction ?? 0.2, kill: c?.kill ?? false,
        };
        this.streak = options.streak ?? 0;
        this.lit = options.lit ?? false;
        this.softDistance = options.softDistance ?? 0.3;
        this.brightness = options.brightness ?? 1;
        this.maxRadius = options.maxRadius ?? 12;
        this.fadeIn = options.fadeIn ?? 0.05;
        this.user = [0, 1, 2, 3].map((i) => [...(options.user?.[i] ?? [0, 0, 0, 0])] as [number, number, number, number]);
        this.seed = options.seed ?? 1;
        this.shaderFiles = {
            emit: options.shaders?.emit ?? "nova/particle_emit.slang",
            update: options.shaders?.update ?? "nova/particle_update.slang",
            render: options.shaders?.render ?? "nova/particle_render.slang",
        };
        this.settingsBuffer = createBuffer({
            size: SETTINGS_FLOATS * 4, stride: SETTINGS_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `nova particle settings ${this.name}`,
        });
    }

    /** Emits `count` particles at once (an explosion, a hit spark) at the next frame. */
    burst(count: number): void {
        this.pendingBurst += Math.max(0, Math.floor(count));
    }

    /**
     * Reads the particle pool back (about two frames later): 12 floats per slot, `position.xyz, age, velocity.xyz, lifetime, size scale, spin, seed, user`.
     * A slot is alive while age < lifetime. For tests and tools; it stalls nothing but copies the whole pool.
     */
    async readback(): Promise<Float32Array> {
        if (!this.pool) return new Float32Array(0);
        return new Float32Array(await this.pool.read());
    }

    /** Kills every particle (the pool is cleared at the next frame). */
    reset(): void {
        this.pool?.dispose();
        this.pool = null;
        this.cursor = 0;
        this.carry = 0;
        this.pendingBurst = 0;
    }

    private pack(ctx: PostContext, dt: number, emitStart: number, emitCount: number): void {
        const s = this.store;
        const set = (i: number, a: number, b: number, c: number, d: number): void => { s[i * 4] = a; s[i * 4 + 1] = b; s[i * 4 + 2] = c; s[i * 4 + 3] = d; };
        const shape = { point: 0, sphere: 1, box: 2, disc: 3 }[this.shape];
        const dir = this.direction;
        const dl = Math.hypot(dir[0], dir[1], dir[2]) || 1;
        set(0, this.position[0], this.position[1], this.position[2], shape);
        set(1, this.size[0], this.size[1], this.size[2], (this.spread * Math.PI) / 180);
        set(2, dir[0] / dl, dir[1] / dl, dir[2] / dl, 0);
        set(3, this.speed[0], this.speed[1], this.lifetime[0], this.lifetime[1]);
        set(4, this.sizeStart, this.sizeEnd, this.sizeRandom, this.spin);
        set(5, ...this.colorStart);
        set(6, ...this.colorEnd);
        set(7, this.gravity[0], this.gravity[1], this.gravity[2], this.drag);
        set(8, this.turbulence.strength, this.turbulence.scale, this.turbulence.speed, this.buoyancy);
        set(9, this.wind.velocity[0], this.wind.velocity[1], this.wind.velocity[2], this.wind.weight);
        const col = this.collision;
        set(10, col.depth > 0 ? 1 : 0, col.restitution, col.friction, col.depth || 0.5);
        const spheres = col.spheres.slice(0, 4);
        set(11, col.ground ?? 0, col.ground === null ? 0 : 1, spheres.length, col.kill ? 1 : 0);
        for (let i = 0; i < 4; i++) set(12 + i, ...(spheres[i] ?? [0, 0, 0, 0]));
        set(16, dt, this.elapsed, emitStart, emitCount);
        set(17, this.capacity, this.seed, this.streak, this.lit ? 1 : 0);
        set(18, this.softDistance, this.brightness, this.maxRadius, this.fadeIn);
        set(19, ctx.focal[0], ctx.focal[1], ctx.perspective ? 1 : 0, 1);
        for (let i = 0; i < 4; i++) set(20 + i, ...(this.user[i] ?? [0, 0, 0, 0]));
        this.settingsBuffer.write(s);
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (!ctx.perspective) return input;
        // One simulation step per frame (the effect may run more than once per frame when several views render).
        const stepped = ctx.frame !== this.lastFrame;
        this.lastFrame = ctx.frame;
        const dt = stepped ? Math.min(Math.max(ctx.deltaTime, 0) * this.timeScale, this.maxStep) : 0;
        if (stepped) this.elapsed += dt;

        // Emission: the carry of the rate keeps fractions of a particle between frames.
        let emitCount = 0;
        if (stepped) {
            this.carry += this.rate * dt;
            emitCount = Math.floor(this.carry) + this.pendingBurst;
            this.carry -= Math.floor(this.carry);
            this.pendingBurst = 0;
            emitCount = Math.min(emitCount, this.capacity);
            if (emitCount > 0) this.lastEmitTime = this.elapsed;
        }
        const idle = this.elapsed - this.lastEmitTime > this.lifetime[1] + 0.1 && emitCount === 0;
        if (idle) return input;

        const w = ctx.renderWidth, h = ctx.renderHeight;
        const key = `${w}x${h}`;
        if (key !== this.accumKey) {
            if (this.accumKey) { const [ow, oh] = this.accumKey.split("x").map(Number) as [number, number]; releaseAccum(ow, oh); }
            this.accum = acquireAccum(w, h);
            this.accumKey = key;
        }
        this.emitPipeline ??= createComputePipeline({ file: this.shaderFiles.emit, entry: "main", name: `nova particle emit ${this.name}` });
        this.updatePipeline ??= createComputePipeline({ file: this.shaderFiles.update, entry: "main", name: `nova particle update ${this.name}` });
        this.renderPipeline ??= createComputePipeline({ file: this.shaderFiles.render, entry: "main", name: `nova particle splat ${this.name}` });
        this.resolvePipeline ??= createComputePipeline({ file: this.shaderFiles.render, entry: "resolve", name: `nova particle resolve ${this.name}` });
        const cap = this.capacity;
        // Sprites above BIG_SPLAT_RADIUS pixels are splatted by a thread group each (the built-in render stage only; a replacement stage draws everything itself).
        const splitBig = this.shaderFiles.render === "nova/particle_render.slang" && this.maxRadius > BIG_SPLAT_RADIUS && this.streak <= 0;
        if (splitBig) this.bigSplatPipeline ??= createComputePipeline({ file: this.shaderFiles.render, entry: "splatBig", name: `nova particle splat big ${this.name}` });
        const base = {
            frame: ctx.frameBuffer, settings: this.settingsBuffer, linearDepth: ctx.linearDepth(), accum: this.accum!.uav, input, exposureState: ctx.exposure, env: ctx.env,
            size: [w, h],
        };
        if (!this.pool) {
            this.pool = createBuffer({ size: cap * PARTICLE_BYTES, stride: PARTICLE_BYTES, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `nova particles ${this.name}` });
            this.clearPipeline ??= createComputePipeline({ file: "nova/particle_update.slang", entry: "clear", name: "nova particle clear" });
            const scratch = ctx.acquire(input.width, input.height);
            this.clearPipeline.dispatchThreads({ ...base, particles: this.pool.uav, output: scratch.uav, count: cap }, [cap]);
            ctx.release(scratch);
        }
        const output = ctx.acquire(input.width, input.height);
        const common = { ...base, particles: this.pool.uav, output: output.uav };
        const emitStart = this.cursor;
        this.pack(ctx, dt, emitStart, emitCount);
        // The update runs before the emission so that new particles start at age 0 on the frame they are drawn.
        if (dt > 0) this.updatePipeline.dispatchThreads({ ...common, count: cap }, [cap]);
        if (emitCount > 0) {
            this.emitPipeline.dispatchThreads({ ...common, count: emitCount }, [emitCount]);
            this.cursor = (this.cursor + emitCount) % cap;
            this.emitted += emitCount;
        }
        this.renderPipeline.dispatchThreads({ ...common, count: cap }, [cap]);
        if (splitBig) {
            // Slots are filled from 0 upward until the ring wraps, so only the first `emitted` slots can be alive; groups are 4096 wide (the 65535 limit per dimension).
            const slots = Math.min(cap, this.emitted);
            if (slots > 0) this.bigSplatPipeline!.dispatch({ ...common, count: cap }, [Math.min(slots, 4096), Math.ceil(slots / 4096)]);
        }
        this.resolvePipeline.dispatchThreads({ ...common, count: cap }, [w, h]);
        return output;
    }

    dispose(): void {
        this.pool?.dispose();
        this.pool = null;
        this.settingsBuffer.dispose();
        if (this.accumKey) {
            const [ow, oh] = this.accumKey.split("x").map(Number) as [number, number];
            releaseAccum(ow, oh);
            this.accumKey = "";
        }
    }
}
