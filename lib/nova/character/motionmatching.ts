import { native } from "nova-native";
import type { AnimationClip, Skeleton } from "../anim";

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
    /** Names of the two foot (ankle) joints. */
    feet: [string, string];
    /** Project contact criterion: model Y (m) and horizontal speed (m/s). */
    contact: (height: number, speed: number) => boolean;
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
 * const db = new MotionDatabase(rig, sources, { feet: [a, b], contact: (height, speed) => height < h && speed < v });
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

    constructor(skeleton: Skeleton, sources: MotionClipSource[], options: MotionDatabaseOptions) {
        this.sources = sources;
        this.sampleRate = options.sampleRate ?? 30;
        this.horizon = options.horizon ?? [0.2, 0.4, 0.6];
        const [footL, footR] = options.feet.map((n) => skeleton.nodeIndex(n)) as [number, number];
        if (footL === footR || typeof options.contact !== "function" || !sources.length || sources.some(s => s.clip.skeleton !== skeleton) || !Number.isFinite(this.sampleRate) || this.sampleRate <= 0 || this.horizon.length !== 3 ||
            !this.horizon.every((x, i) => Number.isFinite(x) && x > (this.horizon[i - 1] ?? 0))) throw new RangeError("invalid motion sampling parameters");
        const instance = native.animCreateInstance(skeleton.handle);
        const model = new Float32Array(skeleton.names.length * 16);
        const pose = (s: MotionClipSource, t: number): [number, number, number, number, number, number] => {
            native.animEvaluate(instance, [{ clip: s.clip.handle, time: t, weight: 1, mode: "blend", maskRoot: -1 }], []);
            native.animReadModel(instance, model);
            return [model[footL * 16 + 12]!, model[footL * 16 + 13]!, model[footL * 16 + 14]!, model[footR * 16 + 12]!, model[footR * 16 + 13]!, model[footR * 16 + 14]!];
        };
        const rows: number[][] = [];
        try {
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
                    this.frames.push({ clip: ci, time: t, contact: [options.contact(p[1], lv), options.contact(p[4], rv)] });
                }
            });
        } finally { native.animDestroyInstance(instance); }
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
