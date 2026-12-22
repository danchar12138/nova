// A procedural humanoid (PLAN 12.14 P11): a 23 joint skeleton, a skinned body mesh built from tapered limbs, a head with face morph targets,
// eyeballs, and procedurally synthesized locomotion clips (idle, walk at several speeds, run, stops). The clips are made with footstep plans and
// two-bone leg IK, so a stance foot stays exactly where it was put down: the motion matching of `nova/character` (and its tests) needs clips whose
// feet do not slide. No external assets: this is the character of the examples, the tests and the benchmark B6; real characters come from glTF.
//
//   const hero = createHumanoid({ skin: new SkinMaterial(), shirt: new ClothMaterial({ baseColor: 0x3a5a9a }) });
//   scene.add(hero.root);
//   hero.animator.play("walk");
//   onFrame(() => { hero.animator.update(time.delta); hero.update(); });
import { Animator, AnimationClip, DeformedGeometry, Skeleton, Skin, SkinnedMesh } from "../anim";
import type { MorphData } from "../anim";
import { BakedGeometry } from "../assets/gltf";
import { Matrix4, Quaternion } from "../math";
import { Group, Mesh } from "../scene";
import { Material, MeshStandardMaterial, EyeMaterial } from "../scene/material";
import { createEyeballGeometry, createIrisTexture } from "./proctex";

import { add, cross, dot, len, mul, norm, qaxis, qfromTo, qinv, qmul, qrot, smooth, sub } from "./qmath";
import type { Q4, V3 } from "./qmath";

// ---- skeleton -----------------------------------------------------------------------------------------------------------------------
interface JointDef { name: string; parent: number; t: V3 }
const J: JointDef[] = [];
const idx: Record<string, number> = {};
function joint(name: string, parent: string | null, t: V3): void {
    idx[name] = J.length;
    J.push({ name, parent: parent === null ? -1 : idx[parent]!, t });
}
joint("root", null, [0, 0, 0]);
joint("hips", "root", [0, 0.95, 0]);
joint("spine", "hips", [0, 0.1, 0]);
joint("spine1", "spine", [0, 0.14, 0]);
joint("chest", "spine1", [0, 0.14, 0]);
joint("neck", "chest", [0, 0.2, 0]);
joint("head", "neck", [0, 0.09, 0]);
for (const [s, x] of [["L", 1], ["R", -1]] as const) {
    joint(`shoulder.${s}`, "chest", [0.06 * x, 0.14, 0]);
    joint(`upperarm.${s}`, `shoulder.${s}`, [0.1 * x, 0, 0]);
    joint(`forearm.${s}`, `upperarm.${s}`, [0.28 * x, 0, 0]);
    joint(`hand.${s}`, `forearm.${s}`, [0.25 * x, 0, 0]);
}
for (const [s, x] of [["L", 1], ["R", -1]] as const) {
    joint(`thigh.${s}`, "hips", [0.09 * x, -0.04, 0]);
    joint(`shin.${s}`, `thigh.${s}`, [0, -0.45, 0]);
    joint(`foot.${s}`, `shin.${s}`, [0, -0.43, 0]);
    joint(`toe.${s}`, `foot.${s}`, [0, -0.03, 0.13]);
}
const NODE_COUNT = J.length;
/** Rest (T-pose) model space joint positions. */
const REST_POS: V3[] = [];
for (const j of J) REST_POS.push(j.parent < 0 ? j.t : add(REST_POS[j.parent]!, j.t));
const THIGH_LEN = 0.45, SHIN_LEN = 0.43, ANKLE_HEIGHT = 0.03;

/**
 * Names of the joints (the order of the skeleton nodes).
 *
 * @example
 * const head = HUMANOID_JOINTS.indexOf("head");   // the same index as humanoidJoint("head")
 */
export const HUMANOID_JOINTS: readonly string[] = J.map((j) => j.name);

// ---- mesh ---------------------------------------------------------------------------------------------------------------------------
interface MeshBuilder {
    vertices: number[];   // 16 floats each
    indices: number[];
}
type Part = "skin" | "shirt" | "trousers" | "shoes";

function packBits(a: number[], shift: number): number {
    let v = 0;
    for (let k = 0; k < 4; k++) v |= (a[k] ?? 0) << (shift * k);
    return v >>> 0;
}

function pushVertex(b: MeshBuilder, scratch: DataView, p: V3, n: V3, uv: [number, number], tangent: V3, joints: number[], weights: number[]): void {
    const o = b.vertices.length;
    b.vertices.push(p[0], p[1], p[2], n[0], n[1], n[2], uv[0], uv[1], tangent[0], tangent[1], tangent[2], 1, 0, 0, 0, 0);
    // joint indices (8 bits each) and weights (8 bits each, summing to 255) are bit patterns in the last two floats
    const w = weights.map((x) => Math.max(0, x));
    const sum = w.reduce((s, x) => s + x, 0) || 1;
    const q = w.map((x) => Math.round(x / sum * 255));
    q[0] = (q[0] ?? 0) + (255 - q.reduce((s, x) => s + x, 0));
    scratch.setUint32(0, packBits(joints, 8), true);
    b.vertices[o + 14] = scratch.getFloat32(0, true);
    scratch.setUint32(0, packBits(q, 8), true);
    b.vertices[o + 15] = scratch.getFloat32(0, true);
}

interface Tube { a: string; b: string; ra: number; rb: number; xs: number; zs: number; part: Part; ring?: number }

function addTube(mb: MeshBuilder, scratch: DataView, t: Tube, radial: number, rings: number): void {
    const ia = idx[t.a]!, ib = idx[t.b]!;
    const A = REST_POS[ia]!, B = REST_POS[ib]!;
    const axis = norm(sub(B, A));
    const slope = (t.rb - t.ra) / len(sub(B, A));
    let u = cross(axis, [0, 0, 1]);
    if (len(u) < 0.2) u = cross(axis, [1, 0, 0]);
    u = norm(u);
    const v = norm(cross(axis, u));
    const parent = J[ia]!.parent;
    const pj = parent <= 0 ? ia : parent;
    const base = mb.vertices.length / 16;
    for (let r = 0; r <= rings; r++) {
        const s = r / rings;
        const wc = 0.5 * smooth(0.6, 1.0, s);
        const wp = pj === ia ? 0 : 0.5 * (1 - smooth(0.0, 0.4, s));
        const center = add(A, mul(sub(B, A), s));
        const radius = t.ra + (t.rb - t.ra) * s;
        for (let k = 0; k < radial; k++) {
            const phi = (k / radial) * Math.PI * 2;
            const d = add(mul(u, Math.cos(phi) * t.xs), mul(v, Math.sin(phi) * t.zs));
            const p = add(center, mul(d, radius));
            const tangent = norm(add(mul(u, -Math.sin(phi) * t.xs), mul(v, Math.cos(phi) * t.zs)));
            const n = norm(cross(tangent, add(axis, mul(d, slope))));
            pushVertex(mb, scratch, p, n, [k / radial, s], tangent, [ia, ib, pj], [1 - wc - wp, wc, wp]);
        }
    }
    for (let r = 0; r < rings; r++) {
        for (let k = 0; k < radial; k++) {
            const k1 = (k + 1) % radial;
            const a = base + r * radial + k, bq = base + r * radial + k1, c = base + (r + 1) * radial + k, d = base + (r + 1) * radial + k1;
            mb.indices.push(a, bq, c, bq, d, c);
        }
    }
}

/** A closed ellipsoid rigidly attached to one joint (head, hands, feet). */
function addEllipsoid(mb: MeshBuilder, scratch: DataView, joint: string, center: V3, radii: V3, lat: number, lon: number): void {
    const ij = idx[joint]!;
    const base = mb.vertices.length / 16;
    for (let i = 0; i <= lat; i++) {
        const th = (i / lat) * Math.PI;
        for (let k = 0; k <= lon; k++) {
            const ph = (k / lon) * Math.PI * 2;
            const dir: V3 = [Math.sin(th) * Math.sin(ph), Math.cos(th), Math.sin(th) * Math.cos(ph)];
            const p = add(center, [dir[0] * radii[0], dir[1] * radii[1], dir[2] * radii[2]]);
            const n = norm([dir[0] / radii[0], dir[1] / radii[1], dir[2] / radii[2]]);
            const tg = norm([radii[0] * Math.cos(ph), 0, -radii[2] * Math.sin(ph)]);
            pushVertex(mb, scratch, p, n, [k / lon, 1 - i / lat], tg, [ij, 0, 0], [1, 0, 0]);
        }
    }
    for (let i = 0; i < lat; i++) {
        for (let k = 0; k < lon; k++) {
            const a = base + i * (lon + 1) + k, b = a + 1, c = a + lon + 1, d = c + 1;
            if (i > 0) mb.indices.push(a, c, b);
            if (i < lat - 1) mb.indices.push(b, c, d);
        }
    }
}

/**
 * The face: morph target names of the head (see FaceRig).
 *
 * @example
 * for (const shape of FACE_SHAPES) console.log(shape, face.weights[shape]);   // `face` is a FaceRig
 */
export const FACE_SHAPES = ["jawOpen", "smile", "frown", "browUp", "browDown", "cheekPuff", "lipPucker", "eyeSquint"] as const;
/** Name of one face morph target of the humanoid head, weight 0..1 (see FaceRig). */
export type FaceShape = (typeof FACE_SHAPES)[number];

/**
 * Center of the head ellipsoid in the humanoid's rest pose, model space (m).
 *
 * @example
 * const [cx, cy, cz] = HEAD_CENTER;   // model space, metres, rest pose
 */
export const HEAD_CENTER: V3 = [0, REST_POS[idx.head!]![1] + 0.09, 0.01];
/**
 * Semi-axes (x, y, z) in m of the head ellipsoid centered at {@link HEAD_CENTER}.
 *
 * @example
 * const [rx, ry, rz] = HEAD_RADII;
 * const headVolume = (4 / 3) * Math.PI * rx * ry * rz;   // m^3 of the head ellipsoid
 */
export const HEAD_RADII: V3 = [0.085, 0.11, 0.1];

function buildPart(part: Part | "all", radial: number, rings: number, headDetail: number): { builder: MeshBuilder; headRange: [number, number] } {
    const mb: MeshBuilder = { vertices: [], indices: [] };
    const scratch = new DataView(new ArrayBuffer(4));
    let headRange: [number, number] = [0, 0];
    const tubes: Tube[] = [
        { a: "hips", b: "spine", ra: 0.16, rb: 0.15, xs: 1, zs: 0.66, part: "trousers" },
        { a: "spine", b: "spine1", ra: 0.15, rb: 0.15, xs: 1, zs: 0.66, part: "shirt" },
        { a: "spine1", b: "chest", ra: 0.15, rb: 0.165, xs: 1.05, zs: 0.7, part: "shirt" },
        { a: "chest", b: "neck", ra: 0.165, rb: 0.07, xs: 1.1, zs: 0.7, part: "shirt" },
        { a: "neck", b: "head", ra: 0.05, rb: 0.05, xs: 1, zs: 1, part: "skin" },
    ];
    for (const s of ["L", "R"]) {
        tubes.push(
            { a: `shoulder.${s}`, b: `upperarm.${s}`, ra: 0.055, rb: 0.052, xs: 1, zs: 1, part: "shirt" },
            { a: `upperarm.${s}`, b: `forearm.${s}`, ra: 0.052, rb: 0.042, xs: 1, zs: 1, part: "shirt" },
            { a: `forearm.${s}`, b: `hand.${s}`, ra: 0.042, rb: 0.032, xs: 1, zs: 1, part: "skin" },
            { a: `thigh.${s}`, b: `shin.${s}`, ra: 0.078, rb: 0.056, xs: 1, zs: 1, part: "trousers" },
            { a: `shin.${s}`, b: `foot.${s}`, ra: 0.056, rb: 0.04, xs: 1, zs: 1, part: "trousers" },
            { a: `foot.${s}`, b: `toe.${s}`, ra: 0.04, rb: 0.032, xs: 1, zs: 1.4, part: "shoes" },
        );
    }
    const want = (p: Part): boolean => part === "all" || part === p;
    for (const t of tubes) if (want(t.part)) addTube(mb, scratch, t, radial, rings);
    if (want("trousers")) addEllipsoid(mb, scratch, "hips", [0, 0.94, 0], [0.17, 0.13, 0.11], 10, 16);
    if (want("skin")) {
        const hs = mb.vertices.length / 16;
        addEllipsoid(mb, scratch, "head", HEAD_CENTER, HEAD_RADII, headDetail, headDetail * 2);
        headRange = [hs, mb.vertices.length / 16];
        for (const [s, x] of [["L", 1], ["R", -1]] as const) {
            const h = REST_POS[idx[`hand.${s}`]!]!;
            addEllipsoid(mb, scratch, `hand.${s}`, [h[0] + 0.055 * x, h[1], h[2] + 0.005], [0.06, 0.022, 0.042], 8, 12);
        }
    }
    if (want("shoes")) {
        for (const s of ["L", "R"]) {
            const f = REST_POS[idx[`foot.${s}`]!]!;
            addEllipsoid(mb, scratch, `foot.${s}`, [f[0], f[1] - 0.005, f[2] + 0.04], [0.05, 0.03, 0.1], 8, 12);
        }
    }
    return { builder: mb, headRange };
}

function toGeometry(mb: MeshBuilder): BakedGeometry {
    const verts = new Float32Array(mb.vertices);
    const min: number[] = [1e9, 1e9, 1e9], max: number[] = [-1e9, -1e9, -1e9];
    for (let i = 0; i < verts.length; i += 16) for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c]!, verts[i + c]!); max[c] = Math.max(max[c]!, verts[i + c]!); }
    return new BakedGeometry(verts, new Uint32Array(mb.indices), min, max);
}

/** Face morph deltas (position and normal delta, 8 floats per target and vertex) of the head vertices; the rest of the mesh does not move. */
function faceMorphs(mb: MeshBuilder, headRange: [number, number]): MorphData {
    const n = mb.vertices.length / 16;
    const deltas = new Float32Array(FACE_SHAPES.length * n * 8);
    const gauss = (d: number, r: number): number => Math.exp(-(d * d) / (2 * r * r));
    for (let i = headRange[0]; i < headRange[1]; i++) {
        const o = i * 16;
        const p: V3 = [mb.vertices[o]!, mb.vertices[o + 1]! - HEAD_CENTER[1], mb.vertices[o + 2]! - HEAD_CENTER[2]];
        const front = smooth(0.0, 0.06, p[2]);
        const set = (shape: FaceShape, d: V3): void => {
            const t = FACE_SHAPES.indexOf(shape);
            const q = (t * n + i) * 8;
            deltas[q] = d[0]; deltas[q + 1] = d[1]; deltas[q + 2] = d[2];
        };
        // jawOpen: everything below the mouth line swings down and back
        const jaw = smooth(-0.015, -0.05, p[1]) * front;
        set("jawOpen", [0, -0.032 * jaw, -0.012 * jaw]);
        // smile / frown: the mouth corners rise (fall) and spread
        const corner = front * gauss(p[1] + 0.045, 0.02) * gauss(Math.abs(p[0]) - 0.03, 0.02);
        set("smile", [Math.sign(p[0]) * 0.008 * corner, 0.012 * corner, 0.004 * corner]);
        set("frown", [-Math.sign(p[0]) * 0.004 * corner, -0.01 * corner, 0]);
        // brows
        const brow = front * gauss(p[1] - 0.035, 0.015) * gauss(Math.abs(p[0]) - 0.03, 0.03);
        set("browUp", [0, 0.012 * brow, 0.003 * brow]);
        set("browDown", [0, -0.01 * brow, 0.004 * brow]);
        // cheeks puff out, lips pucker, the lower eyelids squint
        const cheek = front * gauss(p[1] + 0.02, 0.025) * gauss(Math.abs(p[0]) - 0.055, 0.025);
        set("cheekPuff", [Math.sign(p[0]) * 0.012 * cheek, 0, 0.008 * cheek]);
        const lips = front * gauss(p[1] + 0.045, 0.018) * gauss(p[0], 0.03);
        set("lipPucker", [-p[0] * 0.25 * lips, 0, 0.014 * lips]);
        const eye = front * gauss(p[1] - 0.012, 0.012) * gauss(Math.abs(p[0]) - 0.035, 0.02);
        set("eyeSquint", [0, 0.006 * eye, -0.004 * eye]);
    }
    return { deltas, count: FACE_SHAPES.length, weights: new Array<number>(FACE_SHAPES.length).fill(0), node: -1, names: [...FACE_SHAPES] };
}

// ---- locomotion clips ---------------------------------------------------------------------------------------------------------------
/** A step of one foot: it leaves the ground at `t0` and lands at `t1`, `from` and `to` are world z positions (metres along the walking direction). */
interface Step { t0: number; t1: number; from: number; to: number; lift: number }

interface GaitPlan {
    name: string;
    duration: number;
    /** Root z (world, metres) over time. */
    rootZ: (t: number) => number;
    left: Step[];
    right: Step[];
    /** Where each foot is at t = 0 (world z). */
    startZ: [number, number];
    loop: boolean;
    speed: number;
    /** Arm and spine swing amplitude (0 = standing). */
    swing: number;
    /** Forward lean of the spine in radians. */
    lean: number;
}

function footZ(steps: Step[], start: number, t: number): { z: number; lift: number; phase: number } {
    let z = start;
    for (const s of steps) {
        if (t >= s.t1) { z = s.to; continue; }
        if (t > s.t0) {
            const u = (t - s.t0) / (s.t1 - s.t0);
            const e = u * u * (3 - 2 * u);
            return { z: s.from + (s.to - s.from) * e, lift: s.lift * Math.sin(Math.PI * u), phase: u };
        }
        break;
    }
    return { z, lift: 0, phase: -1 };
}

const FPS = 30;
const LATERAL = 0.09;

function synthesize(skeleton: Skeleton, plan: GaitPlan): AnimationClip {
    const frames = Math.max(2, Math.round(plan.duration * FPS) + 1);
    const times: number[] = [];
    const rot: Q4[][] = J.map(() => []);
    const hipsT: number[] = [];
    for (let f = 0; f < frames; f++) {
        const t = Math.min(plan.duration, f / FPS);
        times.push(t);
        const rz = plan.rootZ(t);
        const feet = [footZ(plan.left, plan.startZ[0], t), footZ(plan.right, plan.startZ[1], t)];
        const sides = [1, -1];
        // pelvis height: low enough that the legs reach both ankles
        let hipJointY = 0.91;
        const targets: V3[] = [];
        for (let s = 0; s < 2; s++) {
            const dz = feet[s]!.z - rz;
            const ankle: V3 = [LATERAL * sides[s]!, ANKLE_HEIGHT + feet[s]!.lift, dz];
            targets.push(ankle);
            const reach = 0.97 * (THIGH_LEN + SHIN_LEN);
            hipJointY = Math.min(hipJointY, ankle[1] + Math.sqrt(Math.max(reach * reach - dz * dz, 0.04)));
        }
        const hipsY = hipJointY + 0.04;
        const cycle = plan.loop ? (t / plan.duration) * Math.PI * 2 : 0;
        const walking = plan.swing > 0 ? 1 : 0;
        const sway = walking * 0.05 * Math.sin(cycle * 2 + 0.0);
        const yaw = walking * 0.08 * Math.sin(cycle);   // pelvis rotation with the stride
        const breathe = plan.swing === 0 ? 0.004 * Math.sin((t / Math.max(plan.duration, 0.01)) * Math.PI * 2) : 0;
        const hipsPos: V3 = [sway * 0.2, hipsY + breathe, 0];
        const model: Q4[] = J.map(() => [0, 0, 0, 1] as Q4);
        model[idx.hips!] = qmul(qaxis([0, 1, 0], yaw), qaxis([0, 0, 1], sway * 0.4));
        // spine counter rotation and lean
        const spineYaw = -yaw * 0.8;
        const lean = qaxis([1, 0, 0], plan.lean);
        for (const n of ["spine", "spine1", "chest"]) model[idx[n]!] = qmul(qaxis([0, 1, 0], spineYaw * 0.6), lean);
        model[idx.neck!] = qaxis([0, 1, 0], -spineYaw * 0.4);
        model[idx.head!] = qmul(qaxis([0, 1, 0], -spineYaw * 0.5), qaxis([1, 0, 0], -plan.lean * 0.6));
        for (const n of ["shoulder.L", "shoulder.R"]) model[idx[n]!] = model[idx.chest!]!;
        // arms: hang down, swing opposite to the legs
        for (let s = 0; s < 2; s++) {
            const side = s === 0 ? "L" : "R";
            const x = sides[s]!;
            const swing = -plan.swing * Math.sin(cycle + (s === 0 ? 0 : Math.PI)) * 0.55;
            const drop = qaxis([0, 0, 1], -1.3 * x);
            const arm = qmul(qaxis([1, 0, 0], swing), qmul(model[idx.chest!]!, drop));
            model[idx[`upperarm.${side}`]!] = arm;
            const elbow = qmul(qaxis([1, 0, 0], swing - 0.25 - plan.swing * 0.5 * (0.5 + 0.5 * Math.sin(cycle + (s === 0 ? 0 : Math.PI)))), qmul(model[idx.chest!]!, drop));
            model[idx[`forearm.${side}`]!] = elbow;
            model[idx[`hand.${side}`]!] = elbow;
        }
        // legs: two-bone IK toward the planned ankle
        for (let s = 0; s < 2; s++) {
            const side = s === 0 ? "L" : "R";
            const thighPos = add(hipsPos, qrot(model[idx.hips!]!, J[idx[`thigh.${side}`]!]!.t));
            const target = targets[s]!;
            const toT = sub(target, thighPos);
            const dist = Math.min(Math.max(len(toT), Math.abs(THIGH_LEN - SHIN_LEN) + 1e-3), THIGH_LEN + SHIN_LEN - 1e-3);
            const dir = norm(toT);
            const x = (THIGH_LEN * THIGH_LEN - SHIN_LEN * SHIN_LEN + dist * dist) / (2 * dist);
            const h = Math.sqrt(Math.max(0, THIGH_LEN * THIGH_LEN - x * x));
            let pole = sub([0, 0, 1], mul(dir, dir[2]));
            if (len(pole) < 1e-4) pole = [0, 0, 1];
            const knee = add(add(thighPos, mul(dir, x)), mul(norm(pole), h));
            const ankle = add(thighPos, mul(dir, dist));
            const thighRot = qfromTo([0, -1, 0], sub(knee, thighPos));
            const shinRot = qfromTo([0, -1, 0], sub(ankle, knee));
            model[idx[`thigh.${side}`]!] = thighRot;
            model[idx[`shin.${side}`]!] = shinRot;
            // foot: flat on the ground, rolling onto the toes at push off and up at heel strike
            const ph = feet[s]!.phase;
            let pitch = 0;
            if (ph >= 0) pitch = 0.5 * Math.sin(Math.PI * ph) * (ph < 0.5 ? 0.6 : -0.4);
            else {
                const rel = target[2];
                pitch = rel < -0.15 ? Math.min(0.5, (-rel - 0.15) * 1.2) : 0;
            }
            model[idx[`foot.${side}`]!] = qaxis([1, 0, 0], -pitch);
            model[idx[`toe.${side}`]!] = qaxis([1, 0, 0], -pitch);
        }
        // locals
        for (let n = 1; n < NODE_COUNT; n++) {
            const p = J[n]!.parent;
            const local = qmul(qinv(model[p]!), model[n]!);
            rot[n]!.push(local);
        }
        rot[0]!.push([0, 0, 0, 1]);
        hipsT.push(hipsPos[0], hipsPos[1], hipsPos[2]);
    }
    const channels: Array<{ node: number; path: string; step: boolean; times: number[]; values: number[] }> = [];
    for (let n = 1; n < NODE_COUNT; n++) {
        channels.push({ node: n, path: "rotation", step: false, times, values: rot[n]!.flatMap((q) => q) });
    }
    channels.push({ node: idx.hips!, path: "translation", step: false, times, values: hipsT });
    void skeleton;
    return new AnimationClip(skeleton, plan.name, plan.duration, channels);
}

/** Forward speed (m/s along +z, the character's facing) of the clips `createHumanoid` builds; the controller moves the character at this speed. */
export interface ClipInfo { name: string; speed: (t: number) => number; loop: boolean; duration: number }

function walkPlan(name: string, v: number, cycle: number, stance: number, lift: number, swing: number, lean: number): GaitPlan {
    // Each foot steps once per cycle and advances one stride (v * cycle) relative to the ground; the left foot starts its swing at t = 0, the right at
    // half a cycle. The start positions make the loop periodic: a foot lands x = v * stance * cycle / 2 ahead of the root and leaves x behind it.
    const swingT = (1 - stance) * cycle, half = cycle / 2, stride = v * cycle;
    const x = v * stance * cycle / 2;
    const lStart = -x, rStart = x - stride + v * (half + swingT);
    const left: Step[] = [{ t0: 0, t1: swingT, from: lStart, to: lStart + stride, lift }];
    const right: Step[] = [{ t0: half, t1: half + swingT, from: rStart, to: rStart + stride, lift }];
    return { name, duration: cycle, rootZ: (t) => v * t, left, right, startZ: [lStart, rStart], loop: true, speed: v, swing, lean };
}

/** A stop from a walk or run: starts like the walk clip at t = 0 (left foot lifting, right planted) and ends in the idle pose, feet beside each other. */
function stopPlan(name: string, v0: number, cycle: number, stance: number): GaitPlan {
    const duration = cycle * 0.7;
    const rootZ = (t: number): number => v0 * (t - (t * t) / (2 * duration));
    const total = rootZ(duration);
    const x = v0 * stance * cycle / 2;
    const rStart = x - v0 * cycle + v0 * (cycle / 2 + (1 - stance) * cycle);
    const left: Step[] = [{ t0: 0, t1: duration * 0.5, from: -x, to: total, lift: 0.06 }];
    const right: Step[] = [{ t0: duration * 0.45, t1: duration * 0.9, from: rStart, to: total, lift: 0.05 }];
    return { name, duration, rootZ, left, right, startZ: [-x, rStart], loop: false, speed: v0, swing: 0.4, lean: 0.04 };
}

function standPlan(): GaitPlan {
    return { name: "idle", duration: 3, rootZ: () => 0, left: [], right: [], startZ: [0, 0], loop: true, speed: 0, swing: 0, lean: 0 };
}

const LOCOMOTION: Array<{ plan: GaitPlan; info: Omit<ClipInfo, "name"> }> = [];
function registerPlans(): void {
    if (LOCOMOTION.length > 0) return;
    const make = (plan: GaitPlan, speed: (t: number) => number): void => { LOCOMOTION.push({ plan, info: { speed, loop: plan.loop, duration: plan.duration } }); };
    make(standPlan(), () => 0);
    make(walkPlan("walk_slow", 0.9, 1.15, 0.65, 0.06, 0.45, 0.03), () => 0.9);
    make(walkPlan("walk", 1.4, 1.0, 0.62, 0.08, 0.6, 0.05), () => 1.4);
    make(walkPlan("walk_fast", 2.0, 0.9, 0.58, 0.1, 0.7, 0.08), () => 2.0);
    make(walkPlan("run", 3.4, 0.72, 0.42, 0.14, 1.0, 0.16), () => 3.4);
    const sw = stopPlan("stop_walk", 1.4, 1.0, 0.62);
    make(sw, (t) => Math.max(0, 1.4 * (1 - t / sw.duration)));
    const sr = stopPlan("stop_run", 3.4, 0.72, 0.42);
    make(sr, (t) => Math.max(0, 3.4 * (1 - t / sr.duration)));
}

/**
 * The locomotion clips (and their speed profiles) built for `skeleton`.
 *
 * @example
 * const { clips, info } = createLocomotionClips(skeleton);
 * const animator = new Animator(skeleton, clips);
 * animator.play("idle");
 */
export function createLocomotionClips(skeleton: Skeleton): { clips: AnimationClip[]; info: Map<string, ClipInfo> } {
    registerPlans();
    const clips: AnimationClip[] = [];
    const info = new Map<string, ClipInfo>();
    for (const { plan, info: i } of LOCOMOTION) {
        const clip = synthesize(skeleton, plan);
        clips.push(clip);
        info.set(clip.name, { name: clip.name, ...i });
    }
    return { clips, info };
}

// ---- the character --------------------------------------------------------------------------------------------------------------------
/** Options of {@link createHumanoid}: body materials, crowd mode, clips and eyes. */
export interface HumanoidOptions {
    /** Materials of the body parts. Defaults: skin, a blue shirt, dark trousers, black shoes. */
    skin?: Material;
    shirt?: Material;
    trousers?: Material;
    shoes?: Material;
    /** One mesh with one material (`skin`) and few triangles: for crowds. */
    crowd?: boolean;
    /** Make the clips (default true). */
    clips?: boolean;
    /** Crowd only. Reuse this character's rig and current pose. The caller updates the source and keeps it alive. */
    poseSource?: Humanoid;
    /** Eyeballs with the iris texture (default true, not for crowds). */
    eyes?: boolean;
    /** Iris color of the eyes. */
    irisColor?: number;
}

/** A humanoid and what is needed to drive it. */
export interface Humanoid {
    /** Add this to the scene; move and turn it to move the character. */
    root: Group;
    skeleton: Skeleton;
    skin: Skin;
    animator: Animator;
    clips: Map<string, ClipInfo>;
    /** Skinned meshes (body parts). */
    meshes: SkinnedMesh[];
    /** The mesh with the face morph targets (the skin part). */
    faceMesh: SkinnedMesh | null;
    /** Eyeball meshes (left, right), parented to the head joint by `update`. */
    eyes: Mesh[];
    /** Eye direction relative to the head: [yaw, pitch] in radians (positive yaw looks to the character's left). */
    look: [number, number];
    /** Places the eyes on the head joint (call after `animator.update`). */
    update(): void;
    dispose(): void;
}

let eyeGeometry: ReturnType<typeof createEyeballGeometry> | null = null;
const geometryCache = new Map<string, { geometries: Map<string, BakedGeometry>; morph: MorphData | null; skinBounds: number }>();

/**
 * Rest pose of the humanoid skeleton as 10 numbers per joint (translation xyz, rotation quaternion xyzw, scale xyz), joints in skeleton order.
 *
 * @example
 * const skeleton = new Skeleton([...HUMANOID_JOINTS], [...HUMANOID_PARENT], humanoidRest());
 */
export function humanoidRest(): number[] {
    const rest: number[] = [];
    for (const j of J) rest.push(j.t[0], j.t[1], j.t[2], 0, 0, 0, 1, 1, 1, 1);
    return rest;
}

/** Builds a humanoid with its own deformed mesh buffers. A crowd member may share a pose source.
 * @example
 * const leader = createHumanoid({ crowd: true });
 * leader.animator.play("walk");
 * const follower = createHumanoid({ crowd: true, poseSource: leader });
 * scene.add(leader.root, follower.root);
 */
export function createHumanoid(options: HumanoidOptions = {}): Humanoid {
    const source = options.poseSource;
    if (source && !options.crowd) throw new Error("poseSource is available for crowd humanoids");
    const skeleton = source?.skeleton ?? new Skeleton(J.map((j) => j.name), J.map((j) => j.parent), humanoidRest());
    const skin = source?.skin ?? new Skin(skeleton, J.map((_, i) => i), Float32Array.from(REST_POS.flatMap((p) =>
        [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -p[0], -p[1], -p[2], 1])));
    const { clips, info } = source || options.clips === false ? { clips: [], info: source?.clips ?? new Map<string, ClipInfo>() } : createLocomotionClips(skeleton);
    const animator = source?.animator ?? new Animator(skeleton, clips);
    const root = new Group();
    root.name = "humanoid";
    const key = options.crowd ? "crowd" : "hero";
    let cached = geometryCache.get(key);
    if (!cached) {
        const geometries = new Map<string, BakedGeometry>();
        let morph: MorphData | null = null;
        if (options.crowd) {
            const { builder } = buildPart("all", 8, 4, 8);
            geometries.set("all", toGeometry(builder));
        } else {
            for (const part of ["skin", "shirt", "trousers", "shoes"] as Part[]) {
                const { builder, headRange } = buildPart(part, 14, 8, 20);
                geometries.set(part, toGeometry(builder));
                if (part === "skin") morph = faceMorphs(builder, headRange);
            }
        }
        cached = { geometries, morph, skinBounds: 0 };
        geometryCache.set(key, cached);
    }
    const meshes: SkinnedMesh[] = [];
    let faceMesh: SkinnedMesh | null = null;
    const dflt = (c: number, rough: number): Material => new MeshStandardMaterial({ color: c, roughness: rough });
    const materials: Record<string, Material> = {
        all: options.skin ?? dflt(0xb88a70, 0.6),
        skin: options.skin ?? dflt(0xd8a98a, 0.55),
        shirt: options.shirt ?? dflt(0x3a5a9a, 0.8),
        trousers: options.trousers ?? dflt(0x2a2a30, 0.8),
        shoes: options.shoes ?? dflt(0x111111, 0.5),
    };
    for (const [part, geometry] of cached.geometries) {
        const morph = part === "skin" && cached.morph ? { ...cached.morph, weights: new Array<number>(FACE_SHAPES.length).fill(0) } : null;
        const g = new DeformedGeometry(geometry, morph, 0.35);
        const mesh = new SkinnedMesh(g, materials[part]!, animator, skin);
        mesh.name = `humanoid ${part}`;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        root.add(mesh);
        meshes.push(mesh);
        if (part === "skin") faceMesh = mesh;
    }
    const eyes: Mesh[] = [];
    if (options.eyes !== false && !options.crowd) {
        const tex = createIrisTexture(options.irisColor ?? 0x4a7a9a);
        for (const x of [1, -1]) {
            const eye = new Mesh(eyeGeometry ??= createEyeballGeometry(0.0125), new EyeMaterial({ baseColorMap: tex }));
            eye.name = x > 0 ? "eye.L" : "eye.R";
            eye.userData.eyeSide = x;
            root.add(eye);
            eyes.push(eye);
        }
    }
    // Place the eye centres 8 mm behind the ellipsoid surface so the front of the iris remains visible.
    const eyeX = 0.034, eyeY = 0.12;
    const dy = eyeY - (HEAD_CENTER[1] - HUMANOID_REST_HEAD[1]);
    const eyeZ = HEAD_CENTER[2] - HUMANOID_REST_HEAD[2] + HEAD_RADII[2] * Math.sqrt(1 - (eyeX / HEAD_RADII[0]) ** 2 - (dy / HEAD_RADII[1]) ** 2) - 0.008;
    const headM = new Matrix4();
    const lookQ = new Quaternion();
    const humanoid: Humanoid = {
        root, skeleton, skin, animator, clips: info, meshes, faceMesh, eyes,
        look: [0, 0],
        update(): void {
            if (eyes.length === 0) return;
            animator.boneMatrix("head", headM);
            const [cy, sy] = [Math.cos(humanoid.look[0] / 2), Math.sin(humanoid.look[0] / 2)], [cp, sp] = [Math.cos(-humanoid.look[1] / 2), Math.sin(-humanoid.look[1] / 2)];
            lookQ.set(cy * sp, sy * cp, -sy * sp, cy * cp);   // yaw about y, then pitch about x
            for (const eye of eyes) {
                const x = eye.userData.eyeSide as number;
                const e = headM.elements;
                const px = eyeX * x, py = eyeY, pz = eyeZ;
                eye.position.set(e[0]! * px + e[4]! * py + e[8]! * pz + e[12]!, e[1]! * px + e[5]! * py + e[9]! * pz + e[13]!, e[2]! * px + e[6]! * py + e[10]! * pz + e[14]!);
                eye.quaternion.setFromRotationMatrix(headM).multiply(lookQ);
            }
        },
        dispose(): void {
            for (const m of meshes) m.deformedGeometry.dispose();
            if (!source) animator.dispose();
        },
    };
    return humanoid;
}

/**
 * Local rest translations of the joints (parents precede children) and their parent indices: the data of the humanoid skeleton.
 *
 * @example
 * const [x, y, z] = HUMANOID_LOCAL[humanoidJoint("head")]!;   // rest translation relative to the parent joint (the neck)
 */
export const HUMANOID_LOCAL: readonly V3[] = J.map((j) => j.t);
/**
 * Parent joint index of every humanoid joint (-1 for the root); parents precede their children.
 *
 * @example
 * const neck = HUMANOID_PARENT[humanoidJoint("head")]!;   // index of the neck joint
 */
export const HUMANOID_PARENT: readonly number[] = J.map((j) => j.parent);
/**
 * Index of a joint of the humanoid by name.
 *
 * @example
 * const head = humanoidJoint("head");
 * const headPosition = hero.animator.bonePosition(head);   // after hero.animator.update(dt)
 */
export function humanoidJoint(name: string): number {
    const i = idx[name];
    if (i === undefined) throw new Error(`humanoid has no joint '${name}'`);
    return i;
}

/**
 * Rest (bind) position of the head joint, model space.
 *
 * @example
 * const [x, y, z] = HUMANOID_REST_HEAD;   // metres above the root: where the head joint sits in the bind pose
 */
export const HUMANOID_REST_HEAD: V3 = REST_POS[idx.head!]!;
