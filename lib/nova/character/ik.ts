// Full-body IK (PLAN P11): hands and feet reach targets, the head looks at one, and the pelvis and spine give way so the limbs can get there.
//
//   const ik = new FullBodyIK(hero);
//   ik.reach("hand.L", [0.3, 1.4, 0.6]);        // model space, metres, weight 1
//   ik.reach("foot.R", [0.1, 0.35, 0.2], 0.8);  // raised foot
//   ik.look([0, 1.6, 3]);
//   hero.animator.update(dt); ik.solve();       // after the clips (and the foot lock), before skinning
//
// The solver works on the local pose (Animator.readLocal / writeLocal): (1) the pelvis moves toward targets that are out of reach, (2) the spine leans
// toward hand targets, (3) aim the chest, neck and head, (4) solve the limbs after their parents have stopped moving.
import { Matrix4, Quaternion, Vector3 } from "../math";
import type { Object3D } from "../scene/object3d";
import type { Humanoid } from "./humanoid";
import { HUMANOID_LOCAL } from "./humanoid";
import { add, dot, len, mul, norm, qfromTo, qinv, qmul, qrot, sub } from "./qmath";
import type { Q4, V3 } from "./qmath";

/** The end effectors of {@link FullBodyIK}: the hands and feet, named after the joints they move. */
export type EffectorName = "hand.L" | "hand.R" | "foot.L" | "foot.R";

interface Limb { root: number; mid: number; end: number; a: number; b: number; dirA: V3; dirB: V3; parent: number }
interface Contact { anchor: Object3D; point: Vector3; socket: Vector3; rotation?: Quaternion; modelRotation?: Q4 }
interface Reach { target: V3; weight: number; contact?: Contact }

/** Identity-free quaternion power: rotation `q` scaled by `t` (0..1), by nlerp from the identity. */
function qscale(q: Q4, t: number): Q4 {
    const s = q[3] < 0 ? -1 : 1;
    const x = q[0] * s * t, y = q[1] * s * t, z = q[2] * s * t, w = 1 + (q[3] * s - 1) * t;
    const l = Math.hypot(x, y, z, w);
    return [x / l, y / l, z / l, w / l];
}

/** Full-body IK for a humanoid: `reach` sets hand and foot targets, `look` sets a head target and `solve()` poses the limbs, pelvis and spine. */
export class FullBodyIK {
    private readonly limbs = new Map<EffectorName, Limb>();
    private readonly reaches = new Map<EffectorName, Reach>();
    private lookTarget: V3 | null = null;
    private lookWeight = 1;
    /** How far (m) the pelvis may move to bring targets within reach. */
    maxPelvisShift = 0.3;
    /** Spine lean toward hand targets, 0..1 (default 0.5). */
    spineLean = 0.5;
    private readonly parents: readonly number[];
    private local = new Float32Array(0);
    private pos: V3[];
    private rot: Q4[];

    constructor(private readonly h: Humanoid) {
        const sk = h.skeleton;
        this.parents = sk.parents;
        const n = sk.names.length;
        this.local = new Float32Array(n * 10);
        this.pos = Array.from({ length: n }, () => [0, 0, 0] as V3);
        this.rot = Array.from({ length: n }, () => [0, 0, 0, 1] as Q4);
        for (const [name, chain] of [
            ["hand.L", ["upperarm.L", "forearm.L", "hand.L"]], ["hand.R", ["upperarm.R", "forearm.R", "hand.R"]],
            ["foot.L", ["thigh.L", "shin.L", "foot.L"]], ["foot.R", ["thigh.R", "shin.R", "foot.R"]],
        ] as Array<[EffectorName, string[]]>) {
            const [r, m, e] = chain.map((c) => sk.nodeIndex(c)) as [number, number, number];
            const tm = HUMANOID_LOCAL[m]!, te = HUMANOID_LOCAL[e]!;
            this.limbs.set(name, { root: r, mid: m, end: e, a: len(tm), b: len(te), dirA: norm(tm), dirB: norm(te), parent: sk.parents[r]! });
        }
    }

    /** Asks an end effector to reach `target` (model space, m); `weight` 0 removes the request. */
    reach(effector: EffectorName, target: V3 | null, weight = 1): this {
        if (!target || weight <= 0) this.reaches.delete(effector); else this.reaches.set(effector, { target: [...target], weight });
        return this;
    }
    /** Follow a scene anchor on each solve. `point` is anchor-local, `socket` is joint-local (both metres,
     * copied, default zero). Optional `rotation` is the joint orientation in anchor space; the relative
     * transform must have orthogonal axes and positive determinant. Otherwise preserve animation orientation.
     * `weight` is 0..1. Null or zero releases the limb;
     * `reach` and `contact` replace one another. Move both roots and evaluate animation before solving.
     * @example ik.contact("foot.L", platform, { point: new Vector3(0, 0.1, 0), socket: new Vector3(0, -0.03, 0) });
     */
    contact(effector: EffectorName, anchor: Object3D | null, options: { point?: Vector3; socket?: Vector3; rotation?: Quaternion; weight?: number } = {}): this {
        const { point = new Vector3(), socket = new Vector3(), weight = 1 } = options;
        if (!anchor || weight === 0) return this.reach(effector, null);
        if (!(weight > 0 && weight <= 1) || ![point.x, point.y, point.z, socket.x, socket.y, socket.z].every(Number.isFinite)) {
            throw new RangeError("contact needs finite offsets and weight in [0,1]");
        }
        const rotation = options.rotation?.clone();
        if (rotation && !(Math.abs(rotation.length() - 1) < 1e-5)) throw new RangeError("contact expects a unit quaternion");
        this.reaches.set(effector, { target: [0, 0, 0], weight, contact: { anchor, point: point.clone(), socket: socket.clone(), rotation } });
        return this;
    }
    /** Actual socket-to-anchor distance (world metres) in the current pose, including later animation edits.
     * Null when no contact is bound. This is not collision or contact force.
     * @example ik.solve(); console.log(ik.contactError("foot.L"));
     */
    contactError(effector: EffectorName): number | null {
        const contact = this.reaches.get(effector)?.contact;
        if (!contact) return null;
        this.h.root.updateWorldMatrix(true, false);
        const joint = this.h.animator.socketPosition(effector, this.h.root.matrixWorld, contact.socket);
        return contact.anchor.localToWorld(contact.point.clone()).distanceTo(new Vector3(...joint));
    }
    private endRotation(r: Reach, limb: Limb): Q4 {
        const raw = this.rot[limb.end]!, desired = r.contact?.modelRotation;
        if (!desired) return raw;
        return r.weight === 1 ? desired : qmul(qscale(qmul(desired, qinv(raw)), r.weight), raw);
    }
    // Recompute the socket offset after pelvis/spine/aim updates.
    private jointTarget(r: Reach, limb: Limb): V3 {
        if (!r.contact) return r.target;
        const s = r.contact.socket;
        return sub(r.target, qrot(this.endRotation(r, limb), [s.x, s.y, s.z]));
    }
    /** The head looks at `target` (model space, m); null stops. */
    look(target: V3 | null, weight = 1): this {
        this.lookTarget = target ? [...target] : null;
        this.lookWeight = weight;
        return this;
    }
    clear(): void { this.reaches.clear(); this.lookTarget = null; }

    /** Runs forward kinematics on `this.local` into `pos` and `rot`. */
    private fk(): void {
        const l = this.local;
        for (let i = 0; i < this.parents.length; i++) {
            const p = this.parents[i]!;
            const lq: Q4 = [l[i * 10 + 3]!, l[i * 10 + 4]!, l[i * 10 + 5]!, l[i * 10 + 6]!];
            const lt: V3 = [l[i * 10]!, l[i * 10 + 1]!, l[i * 10 + 2]!];
            if (p < 0) { this.rot[i] = lq; this.pos[i] = lt; }
            else { this.rot[i] = qmul(this.rot[p]!, lq); this.pos[i] = add(this.pos[p]!, qrot(this.rot[p]!, lt)); }
        }
    }
    private setLocalRot(i: number, modelRot: Q4): void {
        const p = this.parents[i]!;
        const q = p < 0 ? modelRot : qmul(qinv(this.rot[p]!), modelRot);
        this.local.set(q, i * 10 + 3);
    }
    /** Rotates joint `i` (and so its subtree) by `q` in model space about its own position. */
    private rotateJoint(i: number, q: Q4): void { this.setLocalRot(i, qmul(q, this.rot[i]!)); }

    /** Applies the requests to the pose of the last `animator.update`. */
    solve(): void {
        if (this.reaches.size === 0 && !this.lookTarget) return;
        const an = this.h.animator, sk = this.h.skeleton;
        let inverse: Matrix4 | undefined;
        for (const r of this.reaches.values()) if (r.contact) {
            if (!inverse) {
                this.h.root.updateWorldMatrix(true, false);
                inverse = new Matrix4().copy(this.h.root.matrixWorld).invert();
            }
            const { anchor, point } = r.contact;
            anchor.updateWorldMatrix(true, false);
            const relative = new Matrix4().multiplyMatrices(inverse, anchor.matrixWorld);
            const t = point.clone().applyMatrix4(relative);
            if (![t.x, t.y, t.z].every(Number.isFinite)) throw new RangeError("contact requires finite transforms and an invertible character root");
            r.target = [t.x, t.y, t.z];
            if (r.contact.rotation) {
                const basis = new Matrix4().extractRotation(relative);
                // Normalized column determinant is +1 only for a right-handed orthogonal frame.
                if (!(Math.abs(basis.determinant() - 1) < 1e-7)) throw new RangeError("contact orientation needs a non-mirrored, unsheared frame");
                const q = new Quaternion().setFromRotationMatrix(basis).multiply(r.contact.rotation).normalize();
                r.contact.modelRotation = [q.x, q.y, q.z, q.w];
            }
        }
        an.readLocal(this.local);
        this.fk();
        const hips = sk.nodeIndex("hips");

        // (1) pelvis: move toward what is out of reach
        let shift: V3 = [0, 0, 0];
        let wsum = 0;
        for (const [name, r] of this.reaches) {
            const limb = this.limbs.get(name)!;
            const d = sub(this.jointTarget(r, limb), this.pos[limb.root]!);
            const over = len(d) - 0.98 * (limb.a + limb.b);
            if (over > 0) { shift = add(shift, mul(norm(d), over * r.weight)); wsum += r.weight; }
        }
        if (wsum > 0) {
            const s = Math.min(this.maxPelvisShift, len(shift) / wsum) * Math.min(1, wsum);
            const d = mul(norm(shift), s);
            for (let k = 0; k < 3; k++) this.local[hips * 10 + k] = this.local[hips * 10 + k]! + d[k]!;
            this.fk();
        }

        // (2) spine: lean toward hand targets that are still out of reach
        const chest = sk.nodeIndex("chest"), spine1 = sk.nodeIndex("spine1");
        for (const name of ["hand.L", "hand.R"] as EffectorName[]) {
            const r = this.reaches.get(name), limb = this.limbs.get(name);
            if (!r || !limb || this.spineLean <= 0) continue;
            const root = this.pos[limb.root]!;
            const d = sub(this.jointTarget(r, limb), root);
            const over = len(d) - 0.95 * (limb.a + limb.b);
            if (over <= 0) continue;
            for (const j of [spine1, chest]) {
                const from = sub(root, this.pos[j]!), to = sub(add(root, mul(norm(d), Math.min(over, 0.25))), this.pos[j]!);
                if (len(from) < 1e-4) continue;
                this.rotateJoint(j, qscale(qfromTo(from, to), this.spineLean * r.weight * 0.5));
                this.fk();
            }
        }

        // (3) head and neck aim (the head's forward is +z)
        if (this.lookTarget) {
            const head = sk.nodeIndex("head"), neck = sk.nodeIndex("neck");
            for (const [j, share] of [[chest, 0.15], [neck, 0.35], [head, 0.5]] as Array<[number, number]>) {
                const fwd = qrot(this.rot[j]!, [0, 0, 1]);
                const to = sub(this.lookTarget, this.pos[head]!);
                const q = qfromTo(fwd, to);
                this.rotateJoint(j, qscale(q, share * this.lookWeight));
                this.fk();
            }
        }

        // (4) limbs
        for (const [name, r] of this.reaches) {
            const limb = this.limbs.get(name)!;
            const base = this.pos[limb.root]!;
            const endRotation = this.endRotation(r, limb);
            const rawMid = this.pos[limb.mid]!;
            const cur = this.pos[limb.end]!;
            const target = add(cur, mul(sub(this.jointTarget(r, limb), cur), r.weight));
            const toT = sub(target, base);
            const dist = Math.min(Math.max(len(toT), Math.abs(limb.a - limb.b) + 1e-3), limb.a + limb.b - 1e-3);
            const dir = norm(toT);
            const x = (limb.a * limb.a - limb.b * limb.b + dist * dist) / (2 * dist);
            const hgt = Math.sqrt(Math.max(0, limb.a * limb.a - x * x));
            const k0 = sub(rawMid, base);
            let pole = sub(k0, mul(dir, dot(k0, dir)));
            if (len(pole) < 1e-4) {
                const bend: V3 = Math.abs(dir[2]) < 0.99 ? [0, 0, name.startsWith("hand") ? -1 : 1] : [0, -1, 0];
                pole = sub(bend, mul(dir, dot(bend, dir)));
            }
            const mid = add(add(base, mul(dir, x)), mul(norm(pole), hgt));
            const end = add(base, mul(dir, dist));
            const upper = qfromTo(limb.dirA, sub(mid, base));
            const lower = qfromTo(limb.dirB, sub(end, mid));
            this.setLocalRot(limb.root, upper);
            this.fk();
            this.setLocalRot(limb.mid, lower);
            this.fk();
            this.setLocalRot(limb.end, endRotation);
            this.fk();
        }

        an.writeLocal(this.local);
    }
}
