import { native } from "nova-native";
import type { AnimationClip, Skeleton } from "../anim";
import { pathTrajectory, type TrajectorySample } from "../nav";
import type { Vec3 } from "../physics";

/** Motion of an in-place clip. Speed and turn are sampled in clip seconds. */
export interface MotionClipSource {
    clip: AnimationClip;
    loop: boolean;
    /** Forward speed in m/s. Approximate ground velocity adds this to the model-space foot
     * derivative along +Z. It excludes tangential velocity due to root rotation. */
    speed: (t: number) => number;
    /** Yaw rate in rad/s (default 0). */
    turn?: (t: number) => number;
    /** Supply measured displacements at each horizon instead of integrating speed and turn. Mutually exclusive with turn. */
    trajectory?: (t: number, horizon: readonly number[]) => readonly TrajectorySample[];
}

/** Options of a {@link MotionDatabase}. */
export interface MotionDatabaseOptions {
    /** Names of the two foot (ankle) joints. */
    feet: [string, string];
    /** Project contact criterion: model Y (m) and horizontal speed (m/s). */
    contact: (height: number, speed: number) => boolean;
    /** Frames per second of the database (default 30). */
    sampleRate?: number;
    /** Increasing positive lookahead times in seconds (default 0.2, 0.4, 0.6). Each adds three features. */
    horizon?: readonly number[];
}

const STD_FLOOR = 0.08;
const BASE = 10; // Two foot XZ positions, two foot XZ velocities, root XZ velocity.

interface DbFrame { clip: number; time: number; contact: [boolean, boolean] }

function finite(value: number): boolean {
    return Number.isFinite(value) && Number.isFinite(Math.fround(value));
}

// Left-endpoint integration on a fixed grid. Interpolate within a step so adding an earlier
// horizon cannot change a later sample. Neither sampling path advances past the requested time.
function integrate(horizon: readonly number[], speed: (t: number) => number, turn: (t: number) => number): TrajectorySample[] {
    const samples: TrajectorySample[] = [];
    let x = 0, z = 0, yaw = 0;
    for (let k = 0; samples.length < horizon.length; k++) {
        const t = k / 60, end = (k + 1) / 60;
        const v = speed(t), w = turn(t);
        if (!finite(v) || !finite(w)) throw new RangeError(`nonfinite motion speed or turn at lookahead ${t}s`);
        const vx = Math.sin(yaw) * v, vz = Math.cos(yaw) * v;
        while (samples.length < horizon.length && horizon[samples.length]! <= end) {
            const h = horizon[samples.length]! - t;
            samples.push({ x: x + vx * h, z: z + vz * h, yaw: yaw + w * h });
        }
        x += vx / 60; z += vz / 60; yaw += w / 60;
    }
    return samples;
}

function writeTrajectory(row: Float32Array, offset: number, samples: readonly TrajectorySample[], count: number): void {
    if (samples.length !== count) throw new RangeError(`expected ${count} trajectory samples, received ${samples.length}`);
    for (let i = 0; i < count; i++) {
        const p = samples[i];
        if (!p || !finite(p.x) || !finite(p.z) || !finite(p.yaw)) throw new RangeError(`trajectory sample ${i} needs finite x, z and yaw`);
        row[offset + BASE + i * 2] = p.x;
        row[offset + BASE + i * 2 + 1] = p.z;
        row[offset + BASE + count * 2 + i] = p.yaw;
    }
}

/**
 * Pose features of every frame of a set of clips. Samples both endpoints of non-looping clips.
 * Adjacent rows reuse their common half-step pose (normally two native evaluations per row).
 * The default trajectory integrates at 60 Hz, wrapping loop time or holding the final speed and turn.
 *
 * @example
 * const db = new MotionDatabase(rig, sources, { feet: [a, b], contact: (height, speed) => height < h && speed < v });
 */
export class MotionDatabase {
    readonly frames: DbFrame[] = [];
    /** Row-major, stride mean.length. Foot XZ pairs, foot XZ velocities, root XZ velocity,
     * then one XZ pair per horizon followed by all yaw angles. Velocities use clipped half-step differences. */
    readonly features: Float32Array;
    readonly mean: Float32Array;
    readonly invStd: Float32Array;
    readonly sources: readonly Readonly<MotionClipSource>[];
    readonly horizon: readonly number[];
    readonly sampleRate: number;
    private readonly firstFrame: number[] = [];

    constructor(skeleton: Skeleton, sources: readonly MotionClipSource[], options: MotionDatabaseOptions) {
        this.sampleRate = options.sampleRate ?? 30;
        this.horizon = Object.freeze([...(options.horizon ?? [0.2, 0.4, 0.6])]);
        const [footL, footR] = options.feet.map(n => skeleton.nodeIndex(n)) as [number, number];
        if (options.feet.length !== 2 || footL === footR || typeof options.contact !== "function" || !sources.length)
            throw new RangeError("expected motion sources, two distinct feet and a contact predicate");
        if (!Number.isFinite(this.sampleRate) || this.sampleRate <= 0 || !Number.isFinite(1 / this.sampleRate))
            throw new RangeError("motion sampleRate must be positive and finite");
        if (!this.horizon.length || !this.horizon.every((x, i) => Number.isFinite(x) && x > (this.horizon[i - 1] ?? 0)) ||
            !Number.isSafeInteger(Math.ceil(this.horizon.at(-1)! * 60))) throw new RangeError("expected increasing positive motion horizon times in seconds");
        const stride = BASE + this.horizon.length * 3;
        let n = 0;
        for (const s of sources) {
            const d = s.clip.duration;
            if (s.clip.skeleton !== skeleton || !Number.isFinite(d) || d < 0 || typeof s.loop !== "boolean" || typeof s.speed !== "function")
                throw new RangeError(`invalid rig, duration, loop or speed for motion clip '${s.clip.name}'`);
            if ((s.turn !== undefined && typeof s.turn !== "function") || (s.trajectory !== undefined && typeof s.trajectory !== "function") || (s.turn && s.trajectory))
                throw new RangeError(`motion clip '${s.clip.name}' expects either turn or trajectory as a function`);
            this.firstFrame.push(n);
            const ticks = d * this.sampleRate;
            // A duration on a tick can multiply to just above it, e.g. 0.07 * 100.
            const full = Math.floor(ticks), intervals = full / this.sampleRate >= d ? full : full + 1;
            n += Math.max(1, intervals + (s.loop ? 0 : 1));
        }
        this.sources = sources.map(s => ({ clip: s.clip, loop: s.loop, speed: s.speed.bind(s),
            turn: s.turn?.bind(s), trajectory: s.trajectory?.bind(s) }));
        this.firstFrame.push(n);
        if (!Number.isSafeInteger(n * stride)) throw new RangeError("motion feature count exceeds safe integer range");
        this.features = new Float32Array(n * stride);
        this.mean = new Float32Array(stride);
        this.invStd = new Float32Array(stride);
        const model = new Float32Array(skeleton.names.length * 16);
        const instance = native.animCreateInstance(skeleton.handle);
        const pose = (s: MotionClipSource, t: number): [number, number, number, number, number, number] => {
            native.animEvaluate(instance, [{ clip: s.clip.handle, time: t, weight: 1, mode: "blend", maskRoot: -1 }], []);
            native.animReadModel(instance, model);
            return [model[footL * 16 + 12]!, model[footL * 16 + 13]!, model[footL * 16 + 14]!, model[footR * 16 + 12]!, model[footR * 16 + 13]!, model[footR * 16 + 14]!];
        };
        const row = this.features;
        try {
            this.sources.forEach((s, ci) => {
                const d = s.clip.duration, half = 0.5 / this.sampleRate;
                const clipTime = (t: number) => s.loop && d > 0 ? t % d : Math.min(t, d);
                let previous: ReturnType<typeof pose> | undefined, previousTime = -1;
                for (let f = this.firstFrame[ci]!; f < this.firstFrame[ci + 1]!; f++) {
                    const k = f - this.firstFrame[ci]!, t = Math.min(d, k / this.sampleRate);
                    const start = Math.max(0, t === d ? d - half : (k - 0.5) / this.sampleRate);
                    const end = Math.min(d, (k + 0.5) / this.sampleRate);
                    const a = previous && start === previousTime ? previous : pose(s, start);
                    const b = start === end ? a : pose(s, end);
                    const p = t === start ? a : t === end ? b : pose(s, t);
                    previous = b;
                    previousTime = end;
                    const dt = end - start, v = s.speed(t), o = f * stride;
                    if (!finite(v)) throw new RangeError(`invalid motion speed for '${s.clip.name}' at ${t}s`);
                    row[o] = p[0]; row[o + 1] = p[2]; row[o + 2] = p[3]; row[o + 3] = p[5];
                    row[o + 4] = dt ? (b[0] - a[0]) / dt : 0;
                    row[o + 5] = (dt ? (b[2] - a[2]) / dt : 0) + v;
                    row[o + 6] = dt ? (b[3] - a[3]) / dt : 0;
                    row[o + 7] = (dt ? (b[5] - a[5]) / dt : 0) + v;
                    row[o + 9] = v;
                    const trajectory = s.trajectory ? s.trajectory(t, this.horizon) : integrate(this.horizon,
                        h => h === 0 ? v : s.speed(clipTime(t + h)), h => s.turn ? s.turn(clipTime(t + h)) : 0);
                    writeTrajectory(row, o, trajectory, this.horizon.length);
                    const contact: [boolean, boolean] = [options.contact(p[1], Math.hypot(row[o + 4]!, row[o + 5]!)),
                        options.contact(p[4], Math.hypot(row[o + 6]!, row[o + 7]!))];
                    if (typeof contact[0] !== "boolean" || typeof contact[1] !== "boolean") throw new RangeError("contact must return a boolean");
                    this.frames.push({ clip: ci, time: t, contact });
                }
            });
        } finally { native.animDestroyInstance(instance); }
        for (let i = 0; i < stride; i++) {
            let m = 0, variance = 0;
            for (let j = i; j < row.length; j += stride) m += row[j]!;
            if (!Number.isFinite(m)) throw new RangeError(`nonfinite motion feature ${i}`);
            m /= n;
            for (let j = i; j < row.length; j += stride) variance += (row[j]! - m) ** 2;
            this.mean[i] = m;
            this.invStd[i] = 1 / Math.max(STD_FLOOR, Math.sqrt(variance / n));
        }
    }

    /** Nearest frame at clip time in seconds. Wrap by the actual duration for loops, otherwise clamp. */
    frameAt(clip: number, time: number): number {
        const s = this.sources[clip];
        if (!Number.isInteger(clip) || !s || !Number.isFinite(time)) throw new RangeError("invalid motion clip index or time");
        const d = s.clip.duration, first = this.firstFrame[clip]!, last = this.firstFrame[clip + 1]! - 1;
        if (!d) return first;
        const t = s.loop ? time % d : Math.min(Math.max(time, 0), d);
        const phase = t < 0 ? t + d : t;
        const left = Math.min(last, first + Math.floor(phase * this.sampleRate));
        const right = left < last ? left + 1 : s.loop ? first : last;
        const next = left < last ? this.frames[right]!.time : d;
        return phase - this.frames[left]!.time < next - phase ? left : right;
    }
}

/** Current motion and one future input. Omit the target to continue at the current speed. */
export interface MatchQuery {
    /** Current forward speed (m/s). */
    speed: number;
    /** Wanted forward speed in m/s (defaults to speed). Path distances use this constant speed. */
    desiredSpeed?: number;
    /** Wanted yaw rate in rad/s (default 0). Omit with path or trajectory. */
    desiredTurn?: number;
    /** Follow world-space waypoints from points[0]. Initial yaw is in radians from +Z toward +X.
     * Limit travel in metres, e.g. with {@link Physics.sweepPath} distance. Does not move the character. */
    path?: { points: readonly Vec3[]; yaw: number; maxDistance?: number };
    /** Replace prediction with one root-relative sample per database horizon. Omit path and desired inputs. */
    trajectory?: readonly TrajectorySample[];
    /** Frame supplying the current foot features. Omit or use -1 to ignore foot terms. */
    current?: number;
    /** Inspect or replace each candidate's weighted squared distance. Return Infinity to reject it.
     * Also called once for the stay frame, even if its clip is excluded. Lowest cost wins, then first frame. */
    score?: (frame: number, cost: number) => number;
}

/** Best database frame and cost. No eligible frame gives -1, Infinity and a null sample. */
export interface MatchResult {
    frame: number;
    cost: number;
    /** Cost of continuing the running clip (Infinity when omitted or rejected). */
    stayCost: number;
    /** Detached pose input for {@link Animator.evaluatePose}. Use animator.play(sample.clip, sample) to start
     * a different clip. Set restart explicitly to seek within the currently playing clip. */
    sample: { clip: AnimationClip; time: number; loop: boolean; contact: [boolean, boolean] } | null;
}

function checkIndex(index: number, size: number, label: string): void {
    if (!Number.isInteger(index) || index < -1 || index >= size) throw new RangeError(`invalid ${label} ${index}, expected -1 or 0..${size - 1}`);
}

/**
 * Match motion to speed, a navigation path or measured future samples. Search does not advance playback.
 * @example
 * const matcher = new MotionMatcher(db);
 * const { sample } = matcher.search({ speed, path: { points: route.points, yaw, maxDistance: hit?.distance } });
 * if (sample) animator.evaluatePose({ layers: [sample] });
 */
export class MotionMatcher {
    /** Positive time constant in seconds for speed changes while predicting without a path. */
    responsiveness = 0.25;
    /** Editable nonnegative per-feature weights in {@link MotionDatabase.features} order.
     * Each difference is divided by its population standard deviation (floor 0.08) before squaring. */
    readonly weights: number[] = [0.25, 0.25, 0.25, 0.25, 0.3, 0.3, 0.3, 0.3, 0.5, 1.5];

    private readonly row: Float32Array;
    private readonly scale: Float64Array;

    constructor(readonly db: MotionDatabase) {
        this.row = new Float32Array(db.mean.length);
        this.scale = new Float64Array(db.mean.length);
        for (const _ of db.horizon) this.weights.push(1, 2);
        for (const _ of db.horizon) this.weights.push(0.5);
    }

    /** Predict editable root-relative samples at the database horizons. Omit trajectory. Free motion integrates at 60 Hz.
     * Path mode uses arc length in metres, constant nonnegative desired speed and incoming corner headings.
     * @example const trajectory = matcher.predict({ speed, desiredTurn: turn });
     * trajectory[0]!.x += offset;
     * const match = matcher.search({ speed, trajectory });
     */
    predict(q: Pick<MatchQuery, "speed" | "desiredSpeed" | "desiredTurn" | "path">): TrajectorySample[] {
        const speed = q.speed, desired = q.desiredSpeed ?? speed, turn = q.desiredTurn ?? 0;
        if (!finite(speed) || !finite(desired) || !finite(turn)) throw new RangeError("expected finite motion speed, desiredSpeed and desiredTurn");
        if ("trajectory" in q && q.trajectory !== undefined) throw new RangeError("pass a supplied trajectory directly to search");
        if (q.path !== undefined) {
            const { points, yaw, maxDistance } = q.path;
            if (q.desiredTurn !== undefined || desired < 0 || (maxDistance !== undefined && (!finite(maxDistance) || maxDistance < 0)))
                throw new RangeError("path requires nonnegative travel speed and distance and replaces desiredTurn");
            return pathTrajectory(points, yaw, this.db.horizon.map(t => Math.min(t * desired, maxDistance ?? Infinity)));
        }
        const tau = this.responsiveness;
        if (!Number.isFinite(tau) || tau <= 0) throw new RangeError("motion responsiveness must be positive and finite");
        return integrate(this.db.horizon, t => desired + (speed - desired) * Math.exp(-t / tau), () => turn);
    }

    /** Select the lowest-cost frame. Optional stay is the continuation frame for hysteresis.
     * excludeClip is a database source index. Use -1 to omit either. Scans all frames once.
     * @example const result = matcher.search({ speed: 1.2, desiredSpeed: 3 });
     */
    search(q: MatchQuery, stay = -1, excludeClip = -1): MatchResult {
        const db = this.db, current = q.current ?? -1, stride = db.mean.length;
        checkIndex(current, db.frames.length, "current frame");
        checkIndex(stay, db.frames.length, "stay frame");
        checkIndex(excludeClip, db.sources.length, "excluded clip");
        const score = q.score;
        if (score !== undefined && typeof score !== "function") throw new RangeError("motion score must be a function");
        const samples = q.trajectory ?? this.predict(q);
        if (q.trajectory !== undefined) {
            if (!finite(q.speed)) throw new RangeError("expected finite motion speed");
            if (q.path !== undefined || q.desiredSpeed !== undefined || q.desiredTurn !== undefined)
                throw new RangeError("trajectory replaces path, desiredSpeed and desiredTurn");
        }
        // A score callback may query this matcher recursively. Isolate both buffers in that case.
        const row = score ? new Float32Array(stride) : this.row, weights = this.weights;
        if (current >= 0) for (let i = 0; i < 8; i++) row[i] = db.features[current * stride + i]!;
        row[9] = q.speed;
        writeTrajectory(row, 0, samples, db.horizon.length);
        if (weights.length !== stride) throw new RangeError(`expected ${stride} motion weights`);
        // Freeze the metric for this search, including while project scoring callbacks run.
        const scale = score ? new Float64Array(stride) : this.scale;
        for (let i = 0; i < stride; i++) {
            const w = weights[i]!;
            if (!Number.isFinite(w) || w < 0) throw new RangeError(`motion weight ${i} must be finite and nonnegative`);
            scale[i] = w * db.invStd[i]! * db.invStd[i]!;
        }
        let best = -1, cost = Infinity, stayCost = Infinity;
        const first = current < 0 ? 8 : 0;
        for (let f = 0, o = 0; f < db.frames.length; f++, o += stride) {
            const excluded = excludeClip >= 0 && db.frames[f]!.clip === excludeClip;
            if (excluded && f !== stay) continue;
            let c = 0;
            for (let i = first; i < stride; i++) {
                const d = row[i]! - db.features[o + i]!;
                c += scale[i]! * d * d;
            }
            if (!Number.isFinite(c)) throw new RangeError(`nonfinite motion cost at frame ${f}`);
            if (score) {
                c = score(f, c);
                if (!Number.isFinite(c) && c !== Infinity) throw new RangeError(`invalid motion score at frame ${f}`);
            }
            if (f === stay) stayCost = c;
            if (!excluded && c < cost) { best = f; cost = c; }
        }
        const frame = db.frames[best];
        if (!frame) return { frame: -1, cost, stayCost, sample: null };
        const { clip, loop } = db.sources[frame.clip]!;
        return { frame: best, cost, stayCost, sample: { clip, loop, time: frame.time, contact: [...frame.contact] } };
    }
}
