// GPU particle system. A ParticleSystem owns a ring pool of particles on the GPU (48 bytes each) and three compute stages:
// emit (initialize new particles), update (forces, drag, turbulence, wind, collisions with a ground plane, spheres and the depth buffer) and
// render (every live particle is splatted into an additive accumulation buffer, depth tested against the scene, then applied to the scene color).
// Each stage is a Slang shader sharing one parameter block (shaders/nova/particledata.slang), and any of them can be replaced by a project
// shader (`shaders` option) to change how particles are born, move or look. The system is a PostEffect: `renderer.effects.add(system)`.
// It works in every render mode except the converged reference mode (particles are screen space and are not traced).
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuTexture, createBuffer, createComputePipeline,
} from "../gpu";
import { PostEffect, type PostContext } from "../render/post";
import { BoxGeometry, SphereGeometry } from "../scene/geometries";
import type { BufferGeometry } from "../scene/geometry";

const PARTICLE_BYTES = 48;
/** @internal Floats of `ParticleSettings` (shaders/nova/particledata.slang). */
export const SETTINGS_FLOATS = 100;
/** Triangles of a particle mesh at most. */
const MAX_MESH_TRIANGLES = 512;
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
    /** Particles emitted per second. Default 0 (no automatic emission). */
    rate?: number;
    /** Emitter shape: "point", "sphere" (volume, radius `size[0]`), "box" (half extents `size`), "disc" (xz plane, radius `size[0]`). Default "point". */
    shape?: "point" | "sphere" | "box" | "disc";
    /** Emitter center, world space. Default (0, 0, 0). */
    position?: Vec3;
    /** Half extents (box) or radius in the first element (sphere, disc), meters. Default (0.5, 0.5, 0.5). */
    size?: Vec3;
    /** Emission axis (need not be unit). Default (0, 1, 0). */
    direction?: Vec3;
    /** Half angle of the cone the velocities spread in, degrees (180 = every direction). Default 15.
     *
     * @effect 增大散射角会让粒子从一束向外散开，达到 180 度时可朝四面八方飞出。Widening the angle fans out the particle stream until it can spray in all directions at 180 degrees.
     */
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
    /** Collisions. `ground`: height of a plane; `spheres`: up to 4 (x, y, z, radius); `depth`: bounce off the visible scene surfaces (thickness in meters, default 0.5).
     *
     * @effect 粒子撞上指定的地面时可以弹起，也可以在碰撞瞬间消失。Particles can bounce off the specified ground plane or vanish on impact.
     */
    collision?: {
        ground?: number;
        spheres?: readonly Vec4[];
        depth?: boolean | number;
        restitution?: number;
        friction?: number;
        /** Particles die when they hit something (rain). */
        kill?: boolean;
    };
    /** Draw each particle as a streak along its velocity: seconds of travel drawn (rain, sparks). 0 = round sprites. Default 0.
     *
     * @effect 开启拖线后，圆点沿运动方向拉成长条，飞得越快拖线越长。With streaks enabled, round particles stretch along their path, with faster particles leaving longer streaks.
     */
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
    /**
     * Draw every particle as a small solid mesh instead of a soft sprite: "cube", "icosphere" (80 triangles), "shard" (a flat splinter) or your own
     * geometry (at most 512 triangles; `position` and an optional `normal`, centered and scaled so its farthest point is at radius 1). The mesh is
     * scaled by the particle size (`sizeStart`..`sizeEnd` is its diameter), spun by `spin` (rad/s, each particle about its own axis and speed) and
     * colored by `colorStart`..`colorEnd` (its alpha is ignored: shrink the size to fade it out). It is opaque, depth tested against the scene and lit by the
     * sun, the sky and the ambient light when `lit` (default true for meshes; no shadows); unlit it shows the color as radiance. Emission, forces and
     * collisions are the same as for sprites. The motion vectors of the pixels it covers are its own motion.
     */
    mesh?: "cube" | "icosphere" | "shard" | BufferGeometry;
    /** Replacement Slang files (relative to the project's shaders/ directory) for the built-in stages. See shaders/nova/particledata.slang. */
    shaders?: { emit?: string; update?: string; render?: string };
    /** Four free vectors passed to custom stages (`ParticleSettings.user`). */
    user?: readonly Vec4[];
    /** Random seed of the emission. Default 1. */
    seed?: number;
}

/** Unit-radius triangle list of a particle mesh: per triangle 6 float4 (position and normal of each corner). */
function meshTriangleData(mesh: "cube" | "icosphere" | "shard" | BufferGeometry): Float32Array {
    let g: BufferGeometry;
    if (mesh === "cube") g = new BoxGeometry(1, 1, 1);
    else if (mesh === "icosphere") g = new SphereGeometry(0.5, 8, 6);
    else if (mesh === "shard") {
        // A splinter: a flat tetrahedron (4 triangles) longer than it is wide.
        const v = [[0, 0.5, 0], [-0.18, -0.5, 0.05], [0.2, -0.45, 0.08], [0.02, -0.4, -0.12]];
        const faces = [[0, 1, 2], [0, 2, 3], [0, 3, 1], [1, 3, 2]];
        const out = new Float32Array(faces.length * 24);
        faces.forEach((f, i) => {
            const a = v[f[0]!]!, b = v[f[1]!]!, c = v[f[2]!]!;
            const e1 = [b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!], e2 = [c[0]! - a[0]!, c[1]! - a[1]!, c[2]! - a[2]!];
            const n = [e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!];
            const l = Math.hypot(n[0]!, n[1]!, n[2]!) || 1;
            [a, b, c].forEach((p, k) => out.set([p[0]!, p[1]!, p[2]!, 0, n[0]! / l, n[1]! / l, n[2]! / l, 0], i * 24 + k * 8));
        });
        return out;
    } else g = mesh;
    const position = g.getAttribute("position");
    if (!position) throw new Error("ParticleSystem: the particle mesh needs a position attribute");
    const normal = g.getAttribute("normal");
    const count = g.indexCount;
    const triangles = Math.floor(count / 3);
    if (triangles > MAX_MESH_TRIANGLES) throw new Error(`ParticleSystem: the particle mesh has ${triangles} triangles (at most ${MAX_MESH_TRIANGLES})`);
    const vertex = (i: number): number => (g.index ? g.index.getX(i) : i);
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < position.count; i++) { cx += position.getX(i); cy += position.getY(i); cz += position.getZ(i); }
    cx /= position.count; cy /= position.count; cz /= position.count;
    let radius = 1e-6;
    for (let i = 0; i < position.count; i++) radius = Math.max(radius, Math.hypot(position.getX(i) - cx, position.getY(i) - cy, position.getZ(i) - cz));
    const out = new Float32Array(triangles * 24);
    for (let t = 0; t < triangles; t++) {
        const idx = [vertex(t * 3), vertex(t * 3 + 1), vertex(t * 3 + 2)] as const;
        const p = idx.map((i) => [(position.getX(i) - cx) / radius, (position.getY(i) - cy) / radius, (position.getZ(i) - cz) / radius] as const);
        const e1 = [p[1]![0] - p[0]![0], p[1]![1] - p[0]![1], p[1]![2] - p[0]![2]], e2 = [p[2]![0] - p[0]![0], p[2]![1] - p[0]![1], p[2]![2] - p[0]![2]];
        const fn = [e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!];
        const fl = Math.hypot(fn[0]!, fn[1]!, fn[2]!) || 1;
        for (let k = 0; k < 3; k++) {
            const i = idx[k]!;
            const n = normal ? [normal.getX(i), normal.getY(i), normal.getZ(i)] : [fn[0]! / fl, fn[1]! / fl, fn[2]! / fl];
            out.set([p[k]![0], p[k]![1], p[k]![2], 0, n[0]!, n[1]!, n[2]!, 0], t * 24 + k * 8);
        }
    }
    return out;
}

let dummyMesh: GpuBuffer | null = null;
/** @internal A one-triangle buffer for stages that have no mesh (the parameter block always has a `mesh` handle). */
export function dummyMeshBuffer(): GpuBuffer {
    dummyMesh ??= createBuffer({ size: 96, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova particle no mesh" });
    return dummyMesh;
}

/** Shared splat accumulation buffers, one set per target size (the resolve pass clears them again, so systems can take turns). `motion` holds the splats' motion (3 int per pixel). */
const accumulation = new Map<string, { buffer: GpuBuffer; motion: GpuBuffer; users: number }>();

/** @internal Splat accumulation for a render target size (shared by the particle and trail systems); give it back with {@link releaseAccum}. */
export function acquireAccum(width: number, height: number): { buffer: GpuBuffer; motion: GpuBuffer } {
    const key = `${width}x${height}`;
    let entry = accumulation.get(key);
    if (!entry) {
        const buffer = createBuffer({ size: width * height * 16, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `nova particle accum ${key}` });
        buffer.write(new Uint32Array(width * height * 4));
        const motion = createBuffer({ size: width * height * 12, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `nova particle motion accum ${key}` });
        motion.write(new Uint32Array(width * height * 3));
        entry = { buffer, motion, users: 0 };
        accumulation.set(key, entry);
    }
    entry.users++;
    return entry;
}

/** @internal */
export function releaseAccum(width: number, height: number): void {
    const key = `${width}x${height}`;
    const entry = accumulation.get(key);
    if (!entry || --entry.users > 0) return;
    entry.buffer.dispose();
    entry.motion.dispose();
    accumulation.delete(key);
}

let systemCounter = 0;

/**
 * A GPU particle system. Add it to `renderer.effects` (after the fog, which is where the sky and the fog are already applied):
 *
 * @example
 * const particles = new ParticleSystem({ rate, position, lifetime, colorStart, colorEnd });
 * renderer.effects.add(particles);
 */
export class ParticleSystem extends PostEffect {
    readonly name: string;
    /** Particles emitted per second (0 stops the emission; live particles finish their life).
     *
     * @effect 把发射速率降到零后，新粒子停止自动出现，已有粒子继续运动直到寿命结束。Setting the rate to zero stops automatic emission while existing particles keep moving until they expire.
     */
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
    /** Simulation speed multiplier (0 pauses the simulation, particles keep drawing).
     *
     * @effect 时间倍率调到零时，已有粒子停在原处，仍然可见。At zero time scale, existing particles freeze in place and remain visible.
     */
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
    private meshDepthPipeline: ComputePipeline | null = null;
    private meshShadePipeline: ComputePipeline | null = null;
    /** Triangles of the particle mesh (0 = sprites) and its GPU data. */
    private readonly meshTriangles: number;
    private meshBuffer: GpuBuffer | null = null;
    private readonly meshData: Float32Array | null;
    private clearPipeline: ComputePipeline | null = null;
    private accum: { buffer: GpuBuffer; motion: GpuBuffer } | null = null;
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
        this.rate = options.rate ?? 0;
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
        this.meshData = options.mesh ? meshTriangleData(options.mesh) : null;
        this.meshTriangles = this.meshData ? this.meshData.length / 24 : 0;
        this.lit = options.lit ?? this.meshTriangles > 0;
        this.softDistance = options.softDistance ?? 0.3;
        this.brightness = options.brightness ?? 1;
        this.maxRadius = options.maxRadius ?? 12;
        this.fadeIn = options.fadeIn ?? 0.05;
        this.user = [0, 1, 2, 3].map((i) => [...(options.user?.[i] ?? [0, 0, 0, 0])] as [number, number, number, number]);
        this.seed = options.seed ?? 1;
        this.shaderFiles = {
            emit: options.shaders?.emit ?? "nova/particle_emit.slang",
            update: options.shaders?.update ?? "nova/particle_update.slang",
            render: options.shaders?.render ?? (this.meshTriangles > 0 ? "nova/particle_mesh.slang" : "nova/particle_render.slang"),
        };
        this.settingsBuffer = createBuffer({
            size: SETTINGS_FLOATS * 4, stride: SETTINGS_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `nova particle settings ${this.name}`,
        });
    }

    /** Emits `count` particles at once (an explosion, a hit spark) at the next frame.
     *
     * @effect 即使没有持续发射，下一帧也能从发射处一次涌出一批粒子。Even with continuous emission off, a cluster of particles can erupt from the emitter on the next frame.
     */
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
        set(24, this.meshTriangles, this.lit ? 1 : 0, 0, 0);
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
        const meshMode = this.meshTriangles > 0 && this.shaderFiles.render === "nova/particle_mesh.slang";
        if (meshMode) {
            this.meshDepthPipeline ??= createComputePipeline({ file: this.shaderFiles.render, entry: "depthPass", name: `nova particle mesh depth ${this.name}` });
            this.meshShadePipeline ??= createComputePipeline({ file: this.shaderFiles.render, entry: "shadePass", name: `nova particle mesh shade ${this.name}` });
            if (!this.meshBuffer) {
                this.meshBuffer = createBuffer({ size: this.meshData!.byteLength, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `nova particle mesh ${this.name}` });
                this.meshBuffer.write(this.meshData!);
            }
        } else {
            this.renderPipeline ??= createComputePipeline({ file: this.shaderFiles.render, entry: "main", name: `nova particle splat ${this.name}` });
        }
        this.resolvePipeline ??= createComputePipeline({ file: this.shaderFiles.render, entry: "resolve", name: `nova particle resolve ${this.name}` });
        const cap = this.capacity;
        // Sprites above BIG_SPLAT_RADIUS pixels are splatted by a thread group each (the built-in render stage only; a replacement stage draws everything itself).
        const splitBig = this.shaderFiles.render === "nova/particle_render.slang" && this.maxRadius > BIG_SPLAT_RADIUS && this.streak <= 0;
        if (splitBig) this.bigSplatPipeline ??= createComputePipeline({ file: this.shaderFiles.render, entry: "splatBig", name: `nova particle splat big ${this.name}` });
        const base = {
            frame: ctx.frameBuffer, settings: this.settingsBuffer, linearDepth: ctx.linearDepth(), accum: this.accum!.buffer.uav, motionAccum: this.accum!.motion.uav, motion: ctx.motion.uav, mesh: (meshMode ? this.meshBuffer! : dummyMeshBuffer()), input, exposureState: ctx.exposure, env: ctx.env,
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
        if (meshMode) {
            // One thread group per slot; slots are filled from 0 upward until the ring wraps, so only the first `emitted` can be alive (groups are 4096 wide).
            const slots = Math.min(cap, this.emitted);
            if (slots > 0) {
                const groups: [number, number] = [Math.min(slots, 4096), Math.ceil(slots / 4096)];
                this.meshDepthPipeline!.dispatch({ ...common, count: cap }, groups);
                this.meshShadePipeline!.dispatch({ ...common, count: cap }, groups);
            }
        } else {
            this.renderPipeline!.dispatchThreads({ ...common, count: cap }, [cap]);
        }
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
        this.meshBuffer?.dispose();
        this.meshBuffer = null;
        if (this.accumKey) {
            const [ow, oh] = this.accumKey.split("x").map(Number) as [number, number];
            releaseAccum(ow, oh);
            this.accumKey = "";
        }
    }
}
