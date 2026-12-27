// Ribbon trails: camera facing strips that follow moving points (sword swings, projectiles, speed lines). A `RibbonTrails`
// object is one PostEffect that draws many ribbons with the same look; each ribbon is a `RibbonTrail` you move. The points are kept on the CPU (a few hundred
// floats per frame); the GPU rasterizes the strips (shaders/trail_render.slang) into the same accumulation buffer the particles use, so trails are depth tested
// and soft against the scene and write their motion into the motion vectors (DLSS and TAA do not smear them).
import { BufferUsage, ComputePipeline, GpuBuffer, GpuTexture, createBuffer, createComputePipeline } from "../gpu";
import { PostEffect, type PostContext } from "../render/post";
import type { Object3D } from "../scene/object3d";
import { SETTINGS_FLOATS, acquireAccum, dummyMeshBuffer, releaseAccum } from "./particles";

const POINT_FLOATS = 12;   // Particle: posAge, velLife, attr

type Vec4 = readonly [number, number, number, number];

/** Options of a {@link RibbonTrails} set. */
export interface TrailOptions {
    /** Name of the effect in `renderer.effects`. Default "trails". */
    name?: string;
    /** Most ribbons alive at once. Default 64. */
    maxTrails?: number;
    /** Most points of one ribbon (the oldest are dropped when a ribbon is longer). Default 64. */
    maxPoints?: number;
    /** How long a point of a ribbon lives, seconds: the ribbon is this long in time. Default 0.5. */
    lifetime?: number;
    /** A point is added every time the head has moved this far, meters. Smaller = smoother curves, more points. Default 0.05. */
    minDistance?: number;
    /** Width (meters) at the head and at the end of life (the tail). Default [0.1, 0]. */
    width?: readonly [number, number];
    /** Radiance (scene units, before exposure) and opacity at the head and at the end of life. Default white, opacity 1 to 0. */
    colorStart?: Vec4;
    colorEnd?: Vec4;
    /** "additive": the ribbon only adds light (fire, magic, speed lines, never darkens); "alpha": it also hides what is behind it (smoke, tire trails). Default "additive". */
    blend?: "additive" | "alpha";
    /** Softness of the long edges, 0.01 (hard) to 1 (fades over the whole half width). Default 0.6. */
    edgeSoftness?: number;
    /** Distance over which the ribbon fades where it meets scene geometry, meters. Default 0.1. */
    softDistance?: number;
    /** Multiplier of the radiance. Default 1. */
    brightness?: number;
    /** Largest half width on screen, pixels. Default 64. */
    maxRadius?: number;
}

/**
 * One ribbon of a {@link RibbonTrails}: call `setPosition` every frame (or give it a `target` object to follow) and the ribbon grows behind it.
 *
 * @effect 默认情况下，物体移动时会在身后留下一条逐渐变细、淡去的光带。By default, a moving target leaves a ribbon of light that tapers and fades along its path.
 * @example
 * const trail = trails.create();
 * trail.target = blade;                       // follows blade.matrixWorld; or: trail.setPosition(x, y, z) every frame
 * trail.offset = [0, 0.9, 0];                 // the tip of the blade, in the blade's local space
 */
export class RibbonTrail {
    /** Head of the ribbon, world space (set by {@link setPosition}). */
    readonly position: [number, number, number] = [0, 0, 0];
    /** The ribbon grows only while this is true; the existing part keeps fading out. Default true. */
    emitting = true;
    /** When set, the head follows `target.matrixWorld * offset` every frame (`position` is overwritten). */
    target: Object3D | null = null;
    /** Offset of the head in the target's local space, meters. Default (0, 0, 0). */
    offset: [number, number, number] = [0, 0, 0];
    /** Multiplier of the width of this ribbon. Default 1. */
    widthScale = 1;
    /** @internal x, y, z, birth time of each point; newest first. */
    readonly points: number[] = [];
    /** @internal */
    hasHead = false;

    /** @internal */
    constructor(private readonly owner: RibbonTrails) {}

    /** Moves the head of the ribbon to a world position. A jump is drawn as a straight segment: call {@link restart} first to cut the ribbon. */
    setPosition(x: number, y: number, z: number): this {
        this.position[0] = x; this.position[1] = y; this.position[2] = z;
        this.hasHead = true;
        return this;
    }

    /** Start a new ribbon trail at the next position (瞬移后重置拖尾). Discards the existing strip.
     *
     * @effect 重置拖尾后，旧轨迹立即消失，物体瞬移时两地之间不会拉出长线。Resetting clears the old trail immediately so a teleport leaves no long line between the two locations.
     */
    restart(): void {
        this.points.length = 0;
        this.hasHead = false;
    }

    /** Frees the ribbon's slot; its remaining points disappear at once. */
    release(): void {
        this.owner.release(this);
    }
}

/**
 * A set of ribbon trails sharing one look. Add it to `renderer.effects` (after the fog, like the particle systems) and make ribbons with {@link create}.
 *
 * @example
 * const trails = new RibbonTrails({ lifetime: 0.35, width: [0.12, 0], colorStart: [6, 3, 1, 1], colorEnd: [1, 0.2, 0, 0] });
 * renderer.effects.add(trails);
 * const arrow = trails.create();
 * arrow.target = arrowMesh;   // the ribbon follows the mesh
 */
export class RibbonTrails extends PostEffect {
    readonly name: string;
    readonly maxTrails: number;
    readonly maxPoints: number;
    lifetime: number;
    minDistance: number;
    width: [number, number];
    colorStart: [number, number, number, number];
    colorEnd: [number, number, number, number];
    blend: "additive" | "alpha";
    edgeSoftness: number;
    softDistance: number;
    brightness: number;
    maxRadius: number;

    private readonly trails: RibbonTrail[] = [];
    private pointsBuffer: GpuBuffer | null = null;
    private readonly settingsBuffer: GpuBuffer;
    private readonly store = new Float32Array(SETTINGS_FLOATS);
    private readonly pointStore: Float32Array;
    private accum: { buffer: GpuBuffer; motion: GpuBuffer } | null = null;
    private accumKey = "";
    private pipeline: ComputePipeline | null = null;
    private resolvePipeline: ComputePipeline | null = null;
    private elapsed = 0;
    private lastFrame = -1;

    constructor(options: TrailOptions = {}) {
        super();
        this.name = options.name ?? "trails";
        this.maxTrails = Math.max(1, Math.floor(options.maxTrails ?? 64));
        this.maxPoints = Math.max(4, Math.floor(options.maxPoints ?? 64));
        this.lifetime = options.lifetime ?? 0.5;
        this.minDistance = options.minDistance ?? 0.05;
        this.width = [...(options.width ?? [0.1, 0])] as [number, number];
        this.colorStart = [...(options.colorStart ?? [1, 1, 1, 1])] as [number, number, number, number];
        this.colorEnd = [...(options.colorEnd ?? [this.colorStart[0], this.colorStart[1], this.colorStart[2], 0])] as [number, number, number, number];
        this.blend = options.blend ?? "additive";
        this.edgeSoftness = options.edgeSoftness ?? 0.6;
        this.softDistance = options.softDistance ?? 0.1;
        this.brightness = options.brightness ?? 1;
        this.maxRadius = options.maxRadius ?? 64;
        this.pointStore = new Float32Array(this.maxTrails * this.maxPoints * POINT_FLOATS);
        this.settingsBuffer = createBuffer({
            size: SETTINGS_FLOATS * 4, stride: SETTINGS_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `nova trail settings ${this.name}`,
        });
    }

    /** Starts a new ribbon. Throws when `maxTrails` ribbons exist (release finished ones with {@link RibbonTrail.release}). */
    create(): RibbonTrail {
        if (this.trails.length >= this.maxTrails) throw new Error(`RibbonTrails '${this.name}': all ${this.maxTrails} ribbons are in use (raise maxTrails or release some)`);
        const trail = new RibbonTrail(this);
        this.trails.push(trail);
        return trail;
    }

    /** @internal */
    release(trail: RibbonTrail): void {
        const i = this.trails.indexOf(trail);
        if (i >= 0) this.trails.splice(i, 1);
        trail.points.length = 0;
    }

    /** Number of ribbons that exist (released ones do not count). */
    get count(): number { return this.trails.length; }

    /** Cuts every ribbon (they disappear at once; the ribbon objects stay valid). */
    clear(): void {
        for (const t of this.trails) t.restart();
    }

    /** Adds points to the ribbons (once per frame) and drops the expired ones. */
    private advance(): void {
        const now = this.elapsed, minD2 = this.minDistance * this.minDistance;
        for (const t of this.trails) {
            if (t.target) {
                const e = t.target.matrixWorld.elements, o = t.offset;
                t.position[0] = e[0]! * o[0] + e[4]! * o[1] + e[8]! * o[2] + e[12]!;
                t.position[1] = e[1]! * o[0] + e[5]! * o[1] + e[9]! * o[2] + e[13]!;
                t.position[2] = e[2]! * o[0] + e[6]! * o[1] + e[10]! * o[2] + e[14]!;
                t.hasHead = true;
            }
            const pts = t.points;
            if (t.emitting && t.hasHead) {
                const dx = t.position[0] - (pts[0] ?? 1e30), dy = t.position[1] - (pts[1] ?? 0), dz = t.position[2] - (pts[2] ?? 0);
                if (pts.length === 0 || dx * dx + dy * dy + dz * dz >= minD2) pts.unshift(t.position[0], t.position[1], t.position[2], now);
            }
            while (pts.length > 0 && (now - pts[pts.length - 1]! >= this.lifetime || pts.length > (this.maxPoints - 1) * 4)) pts.length -= 4;
        }
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (!ctx.perspective) return input;
        if (ctx.frame !== this.lastFrame) {
            this.lastFrame = ctx.frame;
            this.elapsed += Math.max(ctx.deltaTime, 0);
            this.advance();
        }
        // Pack the ribbons that have something to draw into consecutive rows: the live head first (age 0), then the committed points, newest first.
        const n = this.maxPoints, store = this.pointStore, life = this.lifetime;
        let rows = 0;
        for (const t of this.trails) {
            const pts = t.points;
            const live = t.emitting && t.hasHead;
            if (pts.length === 0 && !live) continue;
            const base = rows * n * POINT_FLOATS;
            let k = 0;
            const put = (x: number, y: number, z: number, age: number): void => {
                const o = base + k * POINT_FLOATS;
                store[o] = x; store[o + 1] = y; store[o + 2] = z; store[o + 3] = age;
                store[o + 4] = 0; store[o + 5] = 0; store[o + 6] = 0; store[o + 7] = life;
                store[o + 8] = t.widthScale; store[o + 9] = 0; store[o + 10] = 0; store[o + 11] = 0;
                k++;
            };
            // The live head is a point of its own only when it is not where the newest committed point already is (a zero length segment has no direction).
            const hx = t.position[0] - (pts[0] ?? 1e30), hy = t.position[1] - (pts[1] ?? 0), hz = t.position[2] - (pts[2] ?? 0);
            if (live && (pts.length === 0 || hx * hx + hy * hy + hz * hz > 1e-8)) put(t.position[0], t.position[1], t.position[2], 0);
            for (let i = 0; i + 3 < pts.length && k < n; i += 4) put(pts[i]!, pts[i + 1]!, pts[i + 2]!, this.elapsed - pts[i + 3]!);
            for (; k < n; k++) {
                const o = base + k * POINT_FLOATS;
                store.fill(0, o, o + POINT_FLOATS);
                store[o + 3] = 1e9; store[o + 7] = 1;
            }
            rows++;
        }
        if (rows === 0) return input;

        const w = ctx.renderWidth, h = ctx.renderHeight;
        const key = `${w}x${h}`;
        if (key !== this.accumKey) {
            if (this.accumKey) { const [ow, oh] = this.accumKey.split("x").map(Number) as [number, number]; releaseAccum(ow, oh); }
            this.accum = acquireAccum(w, h);
            this.accumKey = key;
        }
        this.pointsBuffer ??= createBuffer({
            size: this.maxTrails * n * POINT_FLOATS * 4, stride: POINT_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `nova trail points ${this.name}`,
        });
        this.pipeline ??= createComputePipeline({ file: "nova/trail_render.slang", entry: "main", name: `nova trail ${this.name}` });
        this.resolvePipeline ??= createComputePipeline({ file: "nova/trail_render.slang", entry: "resolve", name: `nova trail resolve ${this.name}` });
        this.pointsBuffer.write(store.subarray(0, rows * n * POINT_FLOATS));

        const s = this.store;
        s.fill(0);
        const set = (i: number, a: number, b: number, c: number, d: number): void => { s[i * 4] = a; s[i * 4 + 1] = b; s[i * 4 + 2] = c; s[i * 4 + 3] = d; };
        set(4, this.width[0], this.width[1], 0, 0);
        set(5, ...this.colorStart);
        set(6, ...this.colorEnd);
        set(17, n, 0, 0, this.blend === "alpha" ? 1 : 0);   // misc.x = points per ribbon, misc.w = blend
        set(18, this.softDistance, this.brightness, this.maxRadius, 0);
        set(19, ctx.focal[0], ctx.focal[1], 1, 1);
        set(20, this.edgeSoftness, 0, 0, 0);
        this.settingsBuffer.write(s);

        const output = ctx.acquire(input.width, input.height);
        const params = {
            frame: ctx.frameBuffer, settings: this.settingsBuffer, particles: this.pointsBuffer.uav, linearDepth: ctx.linearDepth(), accum: this.accum!.buffer.uav,
            motionAccum: this.accum!.motion.uav, motion: ctx.motion.uav, mesh: dummyMeshBuffer(), input, output: output.uav, exposureState: ctx.exposure, env: ctx.env, size: [w, h], count: rows * n,
        };
        this.pipeline.dispatch(params, [n - 1, rows]);
        this.resolvePipeline.dispatchThreads(params, [w, h]);
        return output;
    }

    dispose(): void {
        this.pointsBuffer?.dispose();
        this.pointsBuffer = null;
        this.settingsBuffer.dispose();
        if (this.accumKey) {
            const [ow, oh] = this.accumKey.split("x").map(Number) as [number, number];
            releaseAccum(ow, oh);
            this.accumKey = "";
        }
    }
}
