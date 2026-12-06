// Physical animation blend (PLAN P11): joints that react to hits and to the motion of the body like springs, laid over the animation.
//
//   const phys = new PhysicalAnimation(hero);
//   phys.hit("chest", [0, 0, -1], 3);          // an impulse (strength ~ rad/s): the chest rocks back and the head follows
//   hero.animator.update(dt); phys.update(dt); // after the clips and IK
//
// Every driven joint has a rotation offset on top of the animated rotation. The offset is a damped spring (stiffness `stiffness`, damping ratio
// `damping`) that is pushed by impulses, and by the acceleration of the character (`setRootAcceleration`); it is blended in by `weight` (0 = pure animation, 1 = full offsets). It is a PD driven approximation, not a Jolt rigid body ragdoll.
import type { Humanoid } from "./humanoid";
import { add, cross, len, mul, qmul } from "./qmath";
import type { Q4, V3 } from "./qmath";

interface Driven { node: number; offset: V3; velocity: V3; stiffness: number; inertia: number; limit: number }

/** Joint chains with their stiffness: the spine and head are stiffer than the arms. */
const DEFAULT: Array<[string, number, number, number]> = [
    ["spine", 90, 0.35, 0.5], ["spine1", 80, 0.5, 0.6], ["chest", 70, 0.7, 0.7], ["neck", 60, 0.9, 0.8], ["head", 50, 1.0, 0.9],
    ["upperarm.L", 40, 1.2, 1.2], ["upperarm.R", 40, 1.2, 1.2], ["forearm.L", 30, 1.4, 1.4], ["forearm.R", 30, 1.4, 1.4],
    ["thigh.L", 120, 0.2, 0.3], ["thigh.R", 120, 0.2, 0.3],
];

/** Spring driven reactions laid over the animation: `hit` kicks a joint chain, `setRootAcceleration` feeds in the body's motion and `update(dt)` applies the offsets. */
export class PhysicalAnimation {
    private readonly joints: Driven[] = [];
    private accel: V3 = [0, 0, 0];
    /** Blend between the animation (0) and the animation with the spring offsets (1). */
    weight = 1;
    /** Damping ratio of the springs (1 = critical, default 0.35: a visible wobble). */
    damping = 0.35;
    private local = new Float32Array(0);

    constructor(private readonly h: Humanoid, joints: string[] = DEFAULT.map((d) => d[0])) {
        this.local = new Float32Array(h.skeleton.names.length * 10);
        for (const name of joints) {
            const d = DEFAULT.find((x) => x[0] === name) ?? [name, 60, 0.8, 0.8] as [string, number, number, number];
            this.joints.push({ node: h.skeleton.nodeIndex(name), offset: [0, 0, 0], velocity: [0, 0, 0], stiffness: d[1], inertia: d[2], limit: 0.9 });
        }
    }

    /** Kicks the joint chain: `direction` (model space, unit) is where the hit pushes, `strength` the angular speed in rad/s of the joint it lands on. The joints above it follow with a delay. */
    hit(joint: string, direction: V3, strength: number): void {
        const node = this.h.skeleton.nodeIndex(joint);
        const axis = cross([0, 1, 0], direction);     // pushing a standing body along `direction` rotates it about up x direction
        const a = len(axis) > 1e-5 ? mul(axis, 1 / len(axis)) : [1, 0, 0] as V3;
        for (const j of this.joints) {
            // joints at and above the struck one (descendants of the same chain) rock too, scaled by their inertia
            const above = this.isDescendant(j.node, node) || j.node === node;
            if (!above) continue;
            j.velocity = add(j.velocity, mul(a, strength * j.inertia * (j.node === node ? 1 : 0.6)));
        }
    }

    private isDescendant(node: number, ancestor: number): boolean {
        const p = this.h.skeleton.parents;
        for (let n = p[node]!; n >= 0; n = p[n]!) if (n === ancestor) return true;
        return false;
    }

    /** Acceleration of the character in its own model space (m/s^2): the body's inertia rocks the joints the opposite way. */
    setRootAcceleration(a: V3): void { this.accel = a; }

    /** Steps the springs and writes the pose. Call after the animator (and IK) have posed the skeleton. */
    update(dt: number): void {
        const an = this.h.animator;
        an.readLocal(this.local);
        const l = this.local;
        const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
        const h = dt / steps;
        for (let s = 0; s < steps; s++) {
            for (const j of this.joints) {
                const k = j.stiffness, c = 2 * this.damping * Math.sqrt(k);
                // the acceleration of the body tilts the joint away from it (an inverted pendulum): torque ~ up x acceleration
                const push = mul(cross([0, 1, 0], this.accel), -0.15 * j.inertia);
                for (let a = 0; a < 3; a++) {
                    const acc = -k * j.offset[a]! - c * j.velocity[a]! + push[a]!;
                    j.velocity[a] = j.velocity[a]! + acc * h;
                    j.offset[a] = Math.max(-j.limit, Math.min(j.limit, j.offset[a]! + j.velocity[a]! * h));
                }
            }
        }
        for (const j of this.joints) {
            const o = mul(j.offset, this.weight);
            const ang = len(o);
            if (ang < 1e-6) continue;
            const half = ang / 2, sn = Math.sin(half) / ang;
            const q: Q4 = [o[0]! * sn, o[1]! * sn, o[2]! * sn, Math.cos(half)];
            // the offset acts in the parent's frame: local' = (parent-frame offset) * local; the frame of the parent is approximated by the model frame
            const base = j.node * 10 + 3;
            const lq: Q4 = [l[base]!, l[base + 1]!, l[base + 2]!, l[base + 3]!];
            l.set(qmul(q, lq), base);
        }
        an.writeLocal(l);
    }

    /** Largest current offset angle (rad) of any joint: ~0 when the body has settled. */
    get energy(): number { let m = 0; for (const j of this.joints) m = Math.max(m, len(j.offset), len(j.velocity) * 0.1); return m; }
}
