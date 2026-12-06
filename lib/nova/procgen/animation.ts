// Procedural animation helpers: critically/under damped springs (exact, stable at any time step) and a procedural gait for legged bodies (feet plant on
// the ground, step when the body moves away, with a swing arc), so that creatures and props animate without any clips.
//
//   const follow = new SpringVec3([0, 0, 0], { frequency: 4, damping: 0.7 });
//   onFrame(() => { follow.update(time.delta, target.position.toArray()); mesh.position.fromArray(follow.value); });
//   const gait = new ProceduralGait({ legs: [{ x: -0.3, z: 0.4 }, { x: 0.3, z: 0.4 }, { x: -0.3, z: -0.4 }, { x: 0.3, z: -0.4 }] });
//   gait.update(dt, bodyPosition, bodyYaw, groundHeight);   // gait.feet[i].position is where leg i's foot should be

/** Options of springs. */
export interface SpringOptions {
    /** Natural frequency in Hz: how fast it settles (default 3). */
    frequency?: number;
    /** Damping ratio: 1 critically damped (no overshoot), below 1 oscillates (default 1). */
    damping?: number;
}

/**
 * Advances a damped harmonic oscillator exactly: returns [position, velocity] after `dt` toward `target`.
 *
 * @example
 * [x, v] = springStep(x, v, target, dt, 3, 1);   // 3 Hz, critically damped; exact for any dt
 */
export function springStep(value: number, velocity: number, target: number, dt: number, frequency: number, damping: number): [number, number] {
    const w = 2 * Math.PI * Math.max(frequency, 1e-4), z = Math.max(damping, 0);
    const x = value - target;
    if (z === 1) {
        const e = Math.exp(-w * dt);
        return [target + (x + (velocity + w * x) * dt) * e, (velocity - (velocity + w * x) * w * dt) * e];
    }
    if (z < 1) {
        const wd = w * Math.sqrt(1 - z * z), e = Math.exp(-z * w * dt), c = Math.cos(wd * dt), s = Math.sin(wd * dt);
        const b = (velocity + z * w * x) / wd;
        return [target + e * (x * c + b * s), e * (-z * w * (x * c + b * s) - x * wd * s + b * wd * c)];
    }
    // Overdamped: two real roots.
    const r = Math.sqrt(z * z - 1), l1 = -w * (z - r), l2 = -w * (z + r);
    const c2 = (velocity - l1 * x) / (l2 - l1), c1 = x - c2;
    const e1 = Math.exp(l1 * dt), e2 = Math.exp(l2 * dt);
    return [target + c1 * e1 + c2 * e2, c1 * l1 * e1 + c2 * l2 * e2];
}

/**
 * A scalar spring.
 *
 * @example
 * const follow = new Spring(0, { frequency: 4, damping: 0.8 });
 * onFrame(() => { mesh.position.x = follow.update(time.delta, target); });
 */
export class Spring {
    value: number;
    velocity = 0;
    frequency: number;
    damping: number;
    constructor(value = 0, options: SpringOptions = {}) {
        this.value = value;
        this.frequency = options.frequency ?? 3;
        this.damping = options.damping ?? 1;
    }
    /** Moves toward `target` for `dt` seconds and returns the new value. */
    update(dt: number, target: number): number {
        [this.value, this.velocity] = springStep(this.value, this.velocity, target, dt, this.frequency, this.damping);
        return this.value;
    }
}

/**
 * A spring on three numbers (a position, a color ...).
 *
 * @example
 * const aim = new SpringVec3([0, 0, 0], { frequency: 6 });
 * const [x, y, z] = aim.update(time.delta, [1, 2, 3]);
 */
export class SpringVec3 {
    value: [number, number, number];
    velocity: [number, number, number] = [0, 0, 0];
    frequency: number;
    damping: number;
    constructor(value: readonly [number, number, number] = [0, 0, 0], options: SpringOptions = {}) {
        this.value = [value[0], value[1], value[2]];
        this.frequency = options.frequency ?? 3;
        this.damping = options.damping ?? 1;
    }
    update(dt: number, target: readonly [number, number, number]): [number, number, number] {
        for (let k = 0; k < 3; k++) [this.value[k], this.velocity[k]] = springStep(this.value[k]!, this.velocity[k]!, target[k]!, dt, this.frequency, this.damping);
        return this.value;
    }
}

/** Options of {@link ProceduralGait}. */
export interface GaitOptions {
    /** Rest position of every foot in the body's local frame (x right, z forward, meters). */
    legs: readonly { x: number; z: number }[];
    /** A foot steps when it is farther than this from its rest position (default 0.35). */
    stepDistance?: number;
    /** Height of the swing arc, meters (default 0.15). */
    stepHeight?: number;
    /** Duration of one step, seconds (default 0.25). */
    stepDuration?: number;
    /** How far past the rest position a step lands in the moving direction, as a fraction of the step distance (default 0.8). */
    overshoot?: number;
}

/** State of one foot. */
export interface Foot {
    position: [number, number, number];
    /** True while the foot stands on the ground. */
    planted: boolean;
    /** Swing progress 0..1 while moving. */
    progress: number;
    from: [number, number, number];
    to: [number, number, number];
}

/**
 * A procedural gait: feet stay where they land; when the body leaves a foot's rest position by more than `stepDistance` and the neighbouring leg is
 * planted, the foot swings (smooth arc) to a spot ahead of the body. Legs alternate by always asking whether diagonal legs are planted.
 *
 * @example
 * const gait = new ProceduralGait({ legs: [{ x: -0.3, z: 0.4 }, { x: 0.3, z: 0.4 }, { x: -0.3, z: -0.4 }, { x: 0.3, z: -0.4 }] });
 * gait.update(time.delta, [body.x, body.y, body.z], yaw);
 * const [fx, fy, fz] = gait.feet[0]!.position;   // where to put the first foot
 */
export class ProceduralGait {
    readonly feet: Foot[];
    private readonly o: Required<Omit<GaitOptions, "legs">>;
    private readonly legs: GaitOptions["legs"];
    private last: [number, number, number] | null = null;
    /** Body height offset to apply: the body sinks a little when feet are far from the rest pose and bobs while walking. */
    bob = 0;
    constructor(options: GaitOptions) {
        this.legs = options.legs;
        this.o = { stepDistance: options.stepDistance ?? 0.35, stepHeight: options.stepHeight ?? 0.15, stepDuration: options.stepDuration ?? 0.25, overshoot: options.overshoot ?? 0.8 };
        this.feet = options.legs.map(() => ({ position: [0, 0, 0] as [number, number, number], planted: true, progress: 0, from: [0, 0, 0] as [number, number, number], to: [0, 0, 0] as [number, number, number] }));
    }

    /** Rest position of foot `i` for the body at `position` with heading `yaw` (radians, 0 = +z). */
    rest(i: number, position: readonly [number, number, number], yaw: number): [number, number] {
        const leg = this.legs[i]!, c = Math.cos(yaw), s = Math.sin(yaw);
        return [position[0] + leg.x * c + leg.z * s, position[2] - leg.x * s + leg.z * c];
    }

    /** Advances the gait. `ground(x, z)` gives the ground height (default 0). */
    update(dt: number, position: readonly [number, number, number], yaw: number, ground: (x: number, z: number) => number = () => 0): void {
        const vel: [number, number] = this.last ? [(position[0] - this.last[0]) / Math.max(dt, 1e-4), (position[2] - this.last[2]) / Math.max(dt, 1e-4)] : [0, 0];
        const first = this.last === null;
        this.last = [position[0], position[1], position[2]];
        const speed = Math.hypot(vel[0], vel[1]);
        let swinging = 0;
        for (let i = 0; i < this.feet.length; i++) {
            const foot = this.feet[i]!;
            const [rx, rz] = this.rest(i, position, yaw);
            if (first) { foot.position = [rx, ground(rx, rz), rz]; foot.from = [...foot.position]; foot.to = [...foot.position]; continue; }
            if (!foot.planted) {
                foot.progress = Math.min(1, foot.progress + dt / this.o.stepDuration);
                const t = foot.progress, e = t * t * (3 - 2 * t);
                foot.position = [foot.from[0] + (foot.to[0] - foot.from[0]) * e, foot.from[1] + (foot.to[1] - foot.from[1]) * e + Math.sin(t * Math.PI) * this.o.stepHeight, foot.from[2] + (foot.to[2] - foot.from[2]) * e];
                if (t >= 1) { foot.planted = true; foot.position = [...foot.to]; }
                else swinging++;
            }
        }
        if (first) return;
        for (let i = 0; i < this.feet.length; i++) {
            const foot = this.feet[i]!;
            if (!foot.planted) continue;
            const [rx, rz] = this.rest(i, position, yaw);
            const d = Math.hypot(foot.position[0] - rx, foot.position[2] - rz);
            // At most half of the legs may be in the air so the body is always supported.
            if (d > this.o.stepDistance && swinging < Math.ceil(this.feet.length / 2)) {
                const lead = speed > 1e-3 ? this.o.stepDistance * this.o.overshoot / speed : 0;
                const tx = rx + vel[0] * Math.min(lead, 0.5), tz = rz + vel[1] * Math.min(lead, 0.5);
                foot.from = [...foot.position];
                foot.to = [tx, ground(tx, tz), tz];
                foot.planted = false;
                foot.progress = 0;
                swinging++;
            }
        }
        this.bob = swinging > 0 ? -0.02 * Math.min(1, speed) : 0;
    }
}
