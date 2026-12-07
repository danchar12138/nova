// Motion matching, foot locking and a character controller (PLAN P11).
//
//   const db = new MotionDatabase(hero.skeleton, sources);                 // features of every clip frame, sampled at 30 Hz
//   const ctl = new CharacterController(hero, db);
//   onFrame(() => { ctl.setInput([vx, vz]); ctl.update(time.delta); });    // desired world velocity in m/s
//
// Every 0.1 s the matcher compares a query (the feet of the pose that plays now, the speed over the next 0.2/0.4/0.6 s that the input implies) with the
// feature vector of every database frame and crossfades to the cheapest one when it beats the running clip clearly. The character moves with the
// root speed of the clips (scaled by the playback speed), so the clips' stance feet stand still on the ground; `FootLock` pins a stance foot where it
// touched down with two-bone IK for what the crossfades and the speed scaling leave over.
import { native } from "nova-native";
import type { AnimationClip, Skeleton } from "../anim";
import { Matrix4 } from "../math";
import { add, dot, len, mul, norm, qfromTo, qinv, qmul, sub } from "./qmath";
import type { Q4, V3 } from "./qmath";
import type { Humanoid } from "./humanoid";

/** A clip with the root motion it contains. The root of the clips stays at the origin; the motion is described here, in the character's frame (+z is forward). */
export interface MotionClipSource {
    clip: AnimationClip;
    loop: boolean;
    /** Forward speed in m/s at time `t` seconds into the clip. */
    speed: (t: number) => number;
    /** Yaw rate in rad/s at time `t` (positive turns left, default 0). */
    turn?: (t: number) => number;
}

/** Options of a {@link MotionDatabase}: foot joint names, sampling rate and trajectory horizon. */
export interface MotionDatabaseOptions {
    /** Names of the two foot (ankle) joints (default `foot.L`, `foot.R`). */
    feet?: [string, string];
    /** Frames per second of the database (default 30). */
    sampleRate?: number;
    /** Horizon of the trajectory features in seconds (default 0.2, 0.4, 0.6). */
    horizon?: number[];
}

const FEATURES = 8 + 2 + 6 + 3;     // feet (pos, vel), hips velocity, trajectory positions, trajectory yaw
const GROUP_WEIGHT = [0.25, 0.25, 0.25, 0.25, 0.3, 0.3, 0.3, 0.3, 0.5, 1.5, 1, 2, 1, 2, 1, 2, 0.5, 0.5, 0.5];
const STD_FLOOR = 0.08;

interface DbFrame { clip: number; time: number; contact: [boolean, boolean] }

/**
 * The pose features of every frame of a set of clips.
 *
 * @example
 * const db = new MotionDatabase(hero.skeleton, [{ clip: walk, loop: true, speed: () => 1.4 }]);
 * const own = humanoidMotionDatabase(hero);   // or the database of the humanoid's own clips
 */
export class MotionDatabase {
    readonly frames: DbFrame[] = [];
    readonly features: Float32Array;
    readonly mean = new Float32Array(FEATURES);
    readonly invStd = new Float32Array(FEATURES);
    readonly sources: MotionClipSource[];
    readonly horizon: number[];
    readonly sampleRate: number;
    private readonly firstFrame: number[] = [];
    private readonly frameCount: number[] = [];

    constructor(skeleton: Skeleton, sources: MotionClipSource[], options: MotionDatabaseOptions = {}) {
        this.sources = sources;
        this.sampleRate = options.sampleRate ?? 30;
        this.horizon = options.horizon ?? [0.2, 0.4, 0.6];
        const [footL, footR] = (options.feet ?? ["foot.L", "foot.R"]).map((n) => skeleton.nodeIndex(n)) as [number, number];
        const instance = native.animCreateInstance(skeleton.handle);
        const model = new Float32Array(skeleton.names.length * 16);
        const pose = (s: MotionClipSource, t: number): [number, number, number, number, number, number] => {
            native.animEvaluate(instance, [{ clip: s.clip.handle, time: t, weight: 1, mode: "blend", maskRoot: -1 }], []);
            native.animReadModel(instance, model);
            return [model[footL * 16 + 12]!, model[footL * 16 + 13]!, model[footL * 16 + 14]!, model[footR * 16 + 12]!, model[footR * 16 + 13]!, model[footR * 16 + 14]!];
        };
        const rows: number[][] = [];
        sources.forEach((s, ci) => {
            const d = s.clip.duration;
            const n = Math.max(1, Math.round(d * this.sampleRate) + (s.loop ? 0 : 1));
            this.firstFrame.push(this.frames.length);
            this.frameCount.push(n);
            const dt = 1 / this.sampleRate;
            for (let k = 0; k < n; k++) {
                const t = k * dt;
                const a = pose(s, Math.max(0, t - dt * 0.5)), b = pose(s, Math.min(d, t + dt * 0.5));
                const p = pose(s, t);
                const v = s.speed(t);
                const row: number[] = [];
                // feet: position (x, z) and ground velocity (x, z): the pose velocity plus the root motion
                row.push(p[0], p[2], p[3 + 0], p[3 + 2]);
                row.push((b[0] - a[0]) / dt, (b[2] - a[2]) / dt + v, (b[3] - a[3]) / dt, (b[5] - a[5]) / dt + v);
                row.push(0, v);
                const traj = this.trajectory(s, t);
                for (const q of traj.pos) row.push(q[0], q[1]);
                for (const y of traj.yaw) row.push(y);
                rows.push(row);
                const lv = Math.hypot((b[0] - a[0]) / dt, (b[2] - a[2]) / dt + v), rv = Math.hypot((b[3] - a[3]) / dt, (b[5] - a[5]) / dt + v);
                this.frames.push({ clip: ci, time: t, contact: [p[1] < 0.075 && lv < 0.3, p[4] < 0.075 && rv < 0.3] });
            }
        });
        native.animDestroyInstance(instance);
        const n = rows.length;
        this.features = new Float32Array(n * FEATURES);
        for (let f = 0; f < FEATURES; f++) {
            let m = 0;
            for (const r of rows) m += r[f]!;
            m /= n;
            let var_ = 0;
            for (const r of rows) var_ += (r[f]! - m) * (r[f]! - m);
            this.mean[f] = m;
            this.invStd[f] = 1 / Math.max(STD_FLOOR, Math.sqrt(var_ / n));
        }
        rows.forEach((r, i) => this.features.set(r, i * FEATURES));
    }

    /** Future positions (x, z) and yaw of the character in the frame of the root at clip time `t`. */
    private trajectory(s: MotionClipSource, t: number): { pos: Array<[number, number]>; yaw: number[] } {
        const pos: Array<[number, number]> = [], yaw: number[] = [];
        const d = s.clip.duration;
        let x = 0, z = 0, a = 0, tt = t;
        const h = 1 / 60;
        let k = 0;
        for (const target of this.horizon) {
            while (k * h < target - 1e-9) {
                const tc = s.loop ? tt % d : Math.min(tt, d);
                const v = s.speed(tc), w = s.turn?.(tc) ?? 0;
                x += Math.sin(a) * v * h; z += Math.cos(a) * v * h; a += w * h;
                tt += h; k++;
            }
            pos.push([x, z]); yaw.push(a);
        }
        return { pos, yaw };
    }

    /** Index of the database frame closest to `time` seconds into clip `clip`. */
    frameAt(clip: number, time: number): number {
        const n = this.frameCount[clip]!;
        let k = Math.round(time * this.sampleRate);
        k = this.sources[clip]!.loop ? ((k % n) + n) % n : Math.min(Math.max(k, 0), n - 1);
        return this.firstFrame[clip]! + k;
    }
}

/** What a query asks for: the speed and yaw rate of the character now and as the input wants it to be. */
export interface MatchQuery {
    /** Current forward speed (m/s). */
    speed: number;
    /** Wanted forward speed (m/s). */
    desiredSpeed: number;
    /** Wanted yaw rate (rad/s) over the horizon. */
    desiredTurn?: number;
    /** Database frame of the pose that plays now (supplies the foot terms of the query); -1 for none. */
    current: number;
}

/** Result of `MotionMatcher.search`: the best database `frame` with its `cost`, and the cost of staying on the running clip (`stayCost`, Infinity when there is none). */
export interface MatchResult { frame: number; cost: number; stayCost: number }

/**
 * Searches a MotionDatabase for the frame that best continues the current pose toward the wanted motion.
 *
 * @example
 * const matcher = new MotionMatcher(db);
 * const best = matcher.search({ speed: 1.2, desiredSpeed: 3, current: -1 }, -1);
 * console.log(db.frames[best.frame]!.clip, best.cost);
 */
export class MotionMatcher {
    /** Time constant (s) of the speed change the query assumes. */
    responsiveness = 0.25;
    constructor(readonly db: MotionDatabase) {}

    private query(q: MatchQuery): Float32Array {
        const db = this.db, out = new Float32Array(FEATURES);
        if (q.current >= 0) for (let i = 0; i < 8; i++) out[i] = db.features[q.current * FEATURES + i]!;
        out[9] = q.speed;
        const tau = this.responsiveness, turn = q.desiredTurn ?? 0;
        let k = 0, x = 0, z = 0, a = 0, t = 0;
        const h = 1 / 60;
        for (const target of db.horizon) {
            while (t < target - 1e-9) {
                const v = q.desiredSpeed + (q.speed - q.desiredSpeed) * Math.exp(-t / tau);
                x += Math.sin(a) * v * h; z += Math.cos(a) * v * h; a += turn * h; t += h;
            }
            out[10 + k * 2] = x; out[11 + k * 2] = z; out[16 + k] = a; k++;
        }
        return out;
    }

    private cost(row: Float32Array, frame: number, from: number, skipFeet: boolean): number {
        const db = this.db;
        let c = 0;
        const o = frame * FEATURES;
        for (let i = skipFeet ? 8 : 0; i < FEATURES; i++) {
            const d = (row[i]! - db.features[o + i]!) * db.invStd[i]!;
            c += GROUP_WEIGHT[i]! * d * d;
        }
        void from;
        return c;
    }

    /** Best frame for `q`. `stay` is the frame that keeps the running clip going (its cost is returned for the hysteresis of the caller). */
    search(q: MatchQuery, stay: number, excludeClip = -1): MatchResult {
        const db = this.db, row = this.query(q);
        let best = -1, bestCost = Infinity;
        const skip = q.current < 0;
        for (let f = 0; f < db.frames.length; f++) {
            if (db.frames[f]!.clip === excludeClip) continue;
            const c = this.cost(row, f, q.current, skip);
            if (c < bestCost) { bestCost = c; best = f; }
        }
        return { frame: best, cost: bestCost, stayCost: stay >= 0 ? this.cost(row, stay, q.current, skip) : Infinity };
    }
}

// ---- foot locking ----------------------------------------------------------------------------------------------------------------------
interface FootState {
    pinned: boolean;
    pin: [number, number];
    weight: number;
    /** Heading of the character when the foot was pinned (the foot is twisted by the heading change since). */
    pinHeading: number;
    /** A standing turn step is in progress: the pin moves from `from` to the animated foot. */
    stepping: boolean;
    stepT: number;
    from: [number, number];
}
const LEG_THIGH = 0.45, LEG_SHIN = 0.43;

/**
 * Pins the feet that stand on the ground at the place they touched down, so crossfades, speed changes and curves do not slide them: the pelvis drops
 * when a pinned foot would be out of reach and the legs are solved with two-bone IK on the local pose (readLocal / writeLocal of the Animator).
 * Made for the proportions of `createHumanoid` (thigh.X, shin.X, foot.X; the leg bones point down in the rest pose).
 *
 * @example
 * const lock = new FootLock(hero);
 * hero.animator.update(dt);
 * lock.apply(root.x, root.z, heading, [true, false], dt);   // the left foot is on the ground, the right one swings
 */
export class FootLock {
    readonly feet: FootState[] = [0, 1].map(() => ({ pinned: false, pin: [0, 0] as [number, number], weight: 0, pinHeading: 0, stepping: false, stepT: 0, from: [0, 0] as [number, number] }));
    /** Standing turns: when the character stands on both feet and its heading has turned this far (rad) away from the heading a foot was planted with, that foot steps to the new heading instead of twisting the leg. */
    stepAngle = 0.45;
    /** Seconds one turn step takes. */
    stepTime = 0.22;
    /** Height (m) the stepping foot is lifted at the middle of a step. */
    stepHeight = 0.09;
    /** Largest distance (m) the pin may be away from the animated foot before it is moved. */
    maxDrift = 0.25;
    /** Seconds to fade the lock in and out. */
    fade = 0.08;
    /** Largest drop of the pelvis (m). */
    maxDrop = 0.12;
    private readonly nodes: Array<{ thigh: number; shin: number; foot: number }>;
    private readonly hips: number;
    private local = new Float32Array(0);
    constructor(private readonly h: Humanoid) {
        const sk = h.skeleton;
        this.nodes = ["L", "R"].map((s) => ({ thigh: sk.nodeIndex(`thigh.${s}`), shin: sk.nodeIndex(`shin.${s}`), foot: sk.nodeIndex(`foot.${s}`) }));
        this.hips = sk.nodeIndex("hips");
        this.local = new Float32Array(sk.names.length * 10);
    }

    /** Applies the lock to the pose of the last `animator.update`. `x`, `z`, `heading` give the root's place, `contact` which foot is on the ground now. */
    apply(x: number, z: number, heading: number, contact: [boolean, boolean], dt: number): void {
        const an = this.h.animator;
        const c = Math.cos(heading), s = Math.sin(heading);
        const targets: Array<V3 | null> = [null, null];
        let any = false;
        // A standing turn: both feet planted and the heading has moved away from the one a foot was planted with: the most twisted foot steps (one at a time).
        if (contact[0] && contact[1] && this.feet.every((f) => f.pinned && !f.stepping)) {
            const twist = this.feet.map((f) => Math.abs(Math.atan2(Math.sin(heading - f.pinHeading), Math.cos(heading - f.pinHeading))));
            const i = twist[0]! >= twist[1]! ? 0 : 1;
            if (twist[i]! > this.stepAngle) { const f = this.feet[i]!; f.stepping = true; f.stepT = 0; f.from = [f.pin[0], f.pin[1]]; }
        }
        for (let i = 0; i < 2; i++) {
            const f = this.feet[i]!, n = this.nodes[i]!;
            const p = an.bonePosition(n.foot);
            const wx = x + c * p.x + s * p.z, wz = z - s * p.x + c * p.z;     // model -> world: yaw about y, +z forward
            let lift = 0;
            if (contact[i]) {
                if (!f.pinned) { f.pinned = true; f.pin = [wx, wz]; f.pinHeading = heading; f.stepping = false; }
                else if (f.stepping) {
                    // the foot swings from where it stood to where the animated foot is now (it follows the turning body); it lands there
                    f.stepT = Math.min(1, f.stepT + dt / this.stepTime);
                    const e = f.stepT * f.stepT * (3 - 2 * f.stepT);
                    f.pin = [f.from[0] + (wx - f.from[0]) * e, f.from[1] + (wz - f.from[1]) * e];
                    lift = this.stepHeight * Math.sin(Math.PI * f.stepT);
                    if (f.stepT >= 1) { f.stepping = false; f.pinHeading = heading; }
                } else {
                    const dx = wx - f.pin[0], dz = wz - f.pin[1], d = Math.hypot(dx, dz);
                    if (d > this.maxDrift) { f.pin[0] = wx - dx / d * this.maxDrift; f.pin[1] = wz - dz / d * this.maxDrift; }
                }
                f.weight = Math.min(1, f.weight + dt / this.fade);
            } else {
                f.pinned = false;
                f.stepping = false;
                f.weight = Math.max(0, f.weight - dt / this.fade);
            }
            if (f.weight <= 0) continue;
            any = true;
            const rx = f.pin[0] - x, rz = f.pin[1] - z;
            targets[i] = [c * rx - s * rz, p.y + lift, s * rx + c * rz];      // world -> model
        }
        if (!any) return;
        // pelvis: low enough that both pinned feet are within reach
        const reach = 0.985 * (LEG_THIGH + LEG_SHIN);
        let drop = 0;
        for (let i = 0; i < 2; i++) {
            const t = targets[i];
            if (!t) continue;
            const th = an.bonePosition(this.nodes[i]!.thigh);
            const dy = th.y - t[1], hz2 = (th.x - t[0]) ** 2 + (th.z - t[2]) ** 2;
            if (hz2 + dy * dy > reach * reach) drop = Math.max(drop, dy - Math.sqrt(Math.max(0, reach * reach - hz2)));
        }
        drop = Math.min(this.maxDrop, drop);
        const local = an.readLocal(this.local);
        // what the raw legs look like: the model rotation of the feet and the position of the knees
        const rawFoot: Q4[] = [], rawKnee: V3[] = [];
        for (let i = 0; i < 2; i++) {
            const n = this.nodes[i]!;
            rawFoot.push(modelRotation(an, n.foot));
            const k = an.bonePosition(n.shin);
            rawKnee.push([k.x, k.y - drop, k.z]);
        }
        if (drop > 0) { local[this.hips * 10 + 1] = local[this.hips * 10 + 1]! - drop; an.writeLocal(local); }
        const hipsRot = modelRotation(an, this.hips);
        for (let i = 0; i < 2; i++) {
            const t = targets[i];
            if (!t) continue;
            const n = this.nodes[i]!, w = this.feet[i]!.weight;
            const th = an.bonePosition(n.thigh), ank = an.bonePosition(n.foot);
            const th3: V3 = [th.x, th.y, th.z];
            const target: V3 = [ank.x + (t[0] - ank.x) * w, ank.y + (t[1] - ank.y) * w, ank.z + (t[2] - ank.z) * w];
            const toT = sub(target, th3);
            const dist = Math.min(Math.max(len(toT), Math.abs(LEG_THIGH - LEG_SHIN) + 1e-3), LEG_THIGH + LEG_SHIN - 1e-3);
            const dir = norm(toT);
            const a = (LEG_THIGH * LEG_THIGH - LEG_SHIN * LEG_SHIN + dist * dist) / (2 * dist);
            const hgt = Math.sqrt(Math.max(0, LEG_THIGH * LEG_THIGH - a * a));
            // the knee bends toward where it pointed in the raw pose
            const k0 = sub(rawKnee[i]!, th3);
            let pole = sub(k0, mul(dir, dot(k0, dir)));
            if (len(pole) < 1e-4) pole = [0, 0, 1];
            const knee = add(add(th3, mul(dir, a)), mul(norm(pole), hgt));
            const ankle = add(th3, mul(dir, dist));
            const thighRot = qfromTo([0, -1, 0], sub(knee, th3));
            const shinRot = qfromTo([0, -1, 0], sub(ankle, knee));
            local.set(qmul(qinv(hipsRot), thighRot), n.thigh * 10 + 3);
            local.set(qmul(qinv(thighRot), shinRot), n.shin * 10 + 3);
            local.set(qmul(qinv(shinRot), rawFoot[i]!), n.foot * 10 + 3);
        }
        an.writeLocal(local);
    }
}

const rotScratch = new Matrix4();
/** Model-space rotation of a node as a quaternion [x, y, z, w]. */
function modelRotation(an: Humanoid["animator"], node: number): Q4 {
    const m = an.boneMatrix(node, rotScratch).elements;
    const m00 = m[0]!, m01 = m[4]!, m02 = m[8]!, m10 = m[1]!, m11 = m[5]!, m12 = m[9]!, m20 = m[2]!, m21 = m[6]!, m22 = m[10]!;
    const tr = m00 + m11 + m22;
    if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; return [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s]; }
    if (m00 > m11 && m00 > m22) { const s = Math.sqrt(1 + m00 - m11 - m22) * 2; return [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]; }
    if (m11 > m22) { const s = Math.sqrt(1 + m11 - m00 - m22) * 2; return [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]; }
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    return [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
}

// ---- controller ------------------------------------------------------------------------------------------------------------------------
/** Options of a {@link CharacterController}: steering, search and crossfade timing, speed scaling, foot lock and start pose. */
export interface CharacterControllerOptions {
    /** Maximum yaw rate (rad/s) while steering toward the input direction (default 3.5, less at speed). */
    turnRate?: number;
    /** Maximum yaw rate (rad/s) while standing (slower than the walk speed) with the foot lock on: the feet re-plant in turn steps (see `FootLock.stepAngle`) and need time to keep up (default 2.2). */
    standingTurnRate?: number;
    /** Seconds between searches (default 0.1). */
    searchInterval?: number;
    /** Crossfade time (s) of a transition (default 0.18). */
    fade?: number;
    /** Playback speed range used to match the wanted speed to a clip (default 0.8 to 1.3). */
    speedScale?: [number, number];
    /** Lock the stance feet (default true). */
    footLock?: boolean;
    /** Initial position (x, z) and heading (rad). */
    position?: [number, number];
    heading?: number;
}

/** Drives a humanoid with motion matching: you give it the wanted velocity, it picks the clips, moves the character and locks the feet. */
export class CharacterController {
    readonly matcher: MotionMatcher;
    readonly footLock: FootLock | null;
    position: [number, number];
    heading: number;
    /** Forward speed (m/s) the clips currently move the character at. */
    speed = 0;
    /** Name of the clip that plays now. */
    get clipName(): string { return this.db.sources[this.cur.clip]!.clip.name; }
    /** Which feet are in contact with the ground according to the clips (after the crossfade). */
    contact: [boolean, boolean] = [true, true];
    private desired: [number, number] = [0, 0];
    private cur: { clip: number; time: number; scale: number };
    private prev: { clip: number; time: number; scale: number } | null = null;
    private fadeT = 1;
    private searchT = 0;
    private readonly opts: Required<Pick<CharacterControllerOptions, "turnRate" | "standingTurnRate" | "searchInterval" | "fade">> & { speedScale: [number, number] };

    constructor(readonly humanoid: Humanoid, readonly db: MotionDatabase, options: CharacterControllerOptions = {}) {
        this.matcher = new MotionMatcher(db);
        this.opts = { turnRate: options.turnRate ?? 3.5, standingTurnRate: options.standingTurnRate ?? 2.2, searchInterval: options.searchInterval ?? 0.1, fade: options.fade ?? 0.18, speedScale: options.speedScale ?? [0.8, 1.3] };
        this.position = [...(options.position ?? [0, 0])] as [number, number];
        this.heading = options.heading ?? 0;
        const idle = Math.max(0, db.sources.findIndex((s) => s.speed(0) === 0 && s.loop));
        this.cur = { clip: idle, time: 0, scale: 1 };
        humanoid.animator.play(db.sources[idle]!.clip, { speed: 1 });
        this.footLock = options.footLock === false ? null : new FootLock(humanoid);
        this.sync();
    }

    /** The wanted velocity in world space (m/s, x and z). The character turns toward it and moves at its length. */
    setInput(velocity: [number, number]): void { this.desired = [velocity[0], velocity[1]]; }

    private sync(): void {
        const r = this.humanoid.root;
        r.position.set(this.position[0], 0, this.position[1]);
        r.rotation.y = this.heading;
    }

    private clipSpeed(l: { clip: number; time: number; scale: number }): number {
        const s = this.db.sources[l.clip]!;
        return s.speed(l.time) * l.scale;
    }

    private advance(l: { clip: number; time: number; scale: number }, dt: number): void {
        const s = this.db.sources[l.clip]!, d = s.clip.duration;
        l.time += dt * l.scale;
        if (s.loop) l.time %= d; else l.time = Math.min(l.time, d);
    }

    private transitionTo(frame: number, scale: number): void {
        const f = this.db.frames[frame]!;
        this.prev = { ...this.cur };
        this.cur = { clip: f.clip, time: f.time, scale };
        this.fadeT = 0;
        this.humanoid.animator.play(this.db.sources[f.clip]!.clip, { time: f.time, fade: this.opts.fade, speed: scale, restart: true, loop: this.db.sources[f.clip]!.loop });
    }

    /** One step of `dt` seconds: search, move the root, pose the skeleton, lock the feet and update the Humanoid's scene node. */
    update(dt: number): void {
        const an = this.humanoid.animator, db = this.db;
        const dl = Math.hypot(this.desired[0], this.desired[1]);
        // steering: turn toward the input direction; the wanted forward speed falls while the character is not facing it
        let desiredSpeed = dl;
        if (dl > 0.05) {
            const target = Math.atan2(this.desired[0], this.desired[1]);
            let diff = target - this.heading;
            diff = Math.atan2(Math.sin(diff), Math.cos(diff));
            let rate = Math.max(1.2, this.opts.turnRate - 0.5 * this.speed);   // a fast character turns more slowly
            if (this.footLock && this.speed < 0.3) rate = Math.min(rate, this.opts.standingTurnRate);   // standing: the feet step around, slower
            const step = Math.max(-rate * dt, Math.min(rate * dt, diff));
            this.heading += step;
            desiredSpeed = Math.abs(diff - step) > 1.9 ? dl * 0.3 : dl;   // walk on while turning; nearly turn on the spot when the input points backward
        } else desiredSpeed = 0;

        // search
        this.searchT -= dt;
        const src = db.sources[this.cur.clip]!;
        const finished = !src.loop && this.cur.time >= src.clip.duration - 1e-4;
        if (this.searchT <= 0 || finished) {
            this.searchT = this.opts.searchInterval;
            const stay = db.frameAt(this.cur.clip, this.cur.time);
            const res = this.matcher.search({ speed: this.speed, desiredSpeed, current: stay }, finished ? -1 : stay, finished ? this.cur.clip : -1);
            const target = db.frames[res.frame]!;
            const sameRun = target.clip === this.cur.clip && Math.abs(target.time - this.cur.time) < 0.25;
            if (!sameRun && (finished || res.cost < res.stayCost * 0.8 - 0.15)) {
                const sp = db.sources[target.clip]!.speed(target.time);
                const scale = sp > 0.3 && desiredSpeed > 0.3 ? Math.min(this.opts.speedScale[1], Math.max(this.opts.speedScale[0], desiredSpeed / sp)) : 1;
                this.transitionTo(res.frame, target.clip === this.cur.clip ? 1 : scale);
            } else if (sameRun || true) {
                const sp = db.sources[this.cur.clip]!.speed(this.cur.time);
                if (sp > 0.3 && desiredSpeed > 0.3 && src.loop) {
                    const scale = Math.min(this.opts.speedScale[1], Math.max(this.opts.speedScale[0], desiredSpeed / sp));
                    this.cur.scale = scale;
                    an.play(src.clip, { speed: scale });
                } else if (src.loop) { this.cur.scale = 1; an.play(src.clip, { speed: 1 }); }
            }
        }

        // root motion: the speed of the clips (blended like the crossfade)
        this.fadeT = Math.min(1, this.fadeT + dt / this.opts.fade);
        let v = this.clipSpeed(this.cur);
        if (this.prev && this.fadeT < 1) v = this.clipSpeed(this.prev) * (1 - this.fadeT) + v * this.fadeT;
        else this.prev = null;
        this.speed = v;
        this.position[0] += Math.sin(this.heading) * v * dt;
        this.position[1] += Math.cos(this.heading) * v * dt;
        this.advance(this.cur, dt);
        if (this.prev) this.advance(this.prev, dt);

        // contact: the clip the character is moving to
        const cf = db.frames[db.frameAt(this.cur.clip, this.cur.time)]!;
        this.contact = cf.contact;
        if (this.prev) {
            // while crossfading a foot counts as planted only when both clips plant it
            const pf = db.frames[db.frameAt(this.prev.clip, this.prev.time)]!;
            this.contact = [cf.contact[0] && pf.contact[0], cf.contact[1] && pf.contact[1]];
        }

        // pose, then the foot lock on top of the raw pose

        an.update(dt);
        this.footLock?.apply(this.position[0], this.position[1], this.heading, this.contact, dt);
        this.sync();
        this.humanoid.update();
    }
}

/** The motion database of a procedural humanoid's own locomotion clips (idle, walks, run, stops). */
export function humanoidMotionDatabase(h: Humanoid): MotionDatabase {
    const sources: MotionClipSource[] = [];
    for (const name of h.animator.clipNames) {
        const info = h.clips.get(name);
        if (info) sources.push({ clip: h.animator.clipByName(name), loop: info.loop, speed: info.speed });
    }
    return new MotionDatabase(h.skeleton, sources);
}
