// Strand hair (PLAN P11): thousands of hair strands rendered as thin tubes with the Marschner style hair shading model (HairMaterial), simulated through
// a few dozen guide strands, with distance LODs that trade strands for wider ones, down to a handful of cards.
//
//   const hair = new Hair(hero, { style: "bob", color: 0x4a3020 });
//   hero.animator.update(dt); hero.update(); hair.update(dt, camera);     // after the pose is final
//
// How: the guides are chains of particles simulated here (Verlet with distance constraints, a spring back to the hairstyle that follows the head, gravity,
// inertia from the character's own motion, collision with the head). The result becomes the pose of a small skeleton (one joint per particle) and the
// strands are skinned to the nearest three guides on the GPU like any skinned mesh, so they shadow, refract, ray trace and denoise like the rest.
import { Animator, DeformedGeometry, Skeleton, Skin, SkinnedMesh } from "../anim";
import { BakedGeometry } from "../assets/gltf";
import { Color, Matrix4, Vector3 } from "../math";
import type { Camera } from "../scene";
import { Group } from "../scene";
import { HairMaterial } from "../scene/material";
import type { Material } from "../scene/material";
import type { Humanoid } from "./humanoid";
import { HEAD_CENTER, HEAD_RADII, HUMANOID_REST_HEAD, humanoidJoint } from "./humanoid";
import { add, cross, len, mul, norm, qfromTo, qinv, qmul, qrot, sub } from "./qmath";
import type { Q4, V3 } from "./qmath";

/** Hairstyle presets of {@link Hair}; they differ in strand length (about 0.07, 0.17 and 0.3 m). */
export type HairStyle = "short" | "bob" | "long";

/** Options of a {@link Hair}: style, color and the strand, guide and segment counts. */
export interface HairOptions {
    style?: HairStyle;
    /** Hair color (sRGB 0xRRGGBB). */
    color?: number;
    /** Strands rendered at the highest LOD (default 1200). */
    strands?: number;
    /** Guide strands that are simulated (default 36; at most 40, and guides × (segments + 1) must fit in 255 joints). */
    guides?: number;
    /** Segments per strand (default 6). */
    segments?: number;
    /** Own material (default a HairMaterial of `color`). */
    material?: Material;
    seed?: number;
    /** 0..1: combs the hair back over the head instead of letting it fall straight down (0 = no sweep, the default). */
    sweepBack?: number;
}

const STYLE_LENGTH: Record<HairStyle, number> = { short: 0.07, bob: 0.17, long: 0.3 };

interface Strand { root: V3; normal: V3; points: V3[]; guides: number[]; weights: number[] }

function rng(seed: number): () => number {
    let s = seed >>> 0 || 1;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

/** The shape of a strand growing from the scalp point with outward direction `n`: it leaves along `n` and then falls. */
function strandShape(root: V3, n: V3, length: number, segments: number, sweep = 0): V3[] {
    const pts: V3[] = [root];
    const step = length / segments;
    let p = root;
    for (let r = 1; r <= segments; r++) {
        const t = r / segments;
        const fall = Math.min(1, t * (2.2 + 3 * sweep));
        const down: V3 = [n[0] * 0.2, -1, n[2] * 0.2 - sweep * 1.4];
        let d = norm(add(mul(n, 1 - fall), mul(norm(down), fall)));
        let q = add(p, mul(d, step));
        // keep out of the head: push the point onto the surface of a slightly larger ellipsoid
        const e: V3 = [(q[0] - HEAD_CENTER[0]) / (HEAD_RADII[0] * 1.07), (q[1] - HEAD_CENTER[1]) / (HEAD_RADII[1] * 1.07), (q[2] - HEAD_CENTER[2]) / (HEAD_RADII[2] * 1.07)];
        const el = len(e);
        if (el < 1) {
            const f: V3 = [e[0] / el * HEAD_RADII[0] * 1.07, e[1] / el * HEAD_RADII[1] * 1.07, e[2] / el * HEAD_RADII[2] * 1.07];
            q = add(HEAD_CENTER, f);
            d = norm(sub(q, p));
        }
        pts.push(q);
        p = q;
    }
    return pts;
}

function makeStrands(count: number, guides: number, segments: number, style: HairStyle, rnd: () => number, sweep = 0): { strands: Strand[]; guideStrands: Strand[] } {
    const baseLength = STYLE_LENGTH[style];
    const scalp: Strand[] = [];
    while (scalp.length < count + guides) {
        const v: V3 = [rnd() * 2 - 1, rnd() * 2 - 1, rnd() * 2 - 1];
        const n = norm(v);
        if (n[1] < -0.1) continue;                    // not below the ears
        if (n[2] > 0.3 && n[1] < 0.55) continue;      // hairline: nothing on the face
        if (n[2] > 0.7) continue;
        const root: V3 = [HEAD_CENTER[0] + n[0] * HEAD_RADII[0], HEAD_CENTER[1] + n[1] * HEAD_RADII[1], HEAD_CENTER[2] + n[2] * HEAD_RADII[2]];
        // longer at the back and the sides than on top
        const length = baseLength * (0.55 + 0.5 * Math.max(0, 0.6 - n[1]) + 0.25 * rnd()) * (n[1] > 0.7 ? 0.5 : 1);
        scalp.push({ root, normal: norm([n[0] / HEAD_RADII[0], n[1] / HEAD_RADII[1], n[2] / HEAD_RADII[2]]), points: strandShape(root, n, length, segments, sweep), guides: [], weights: [] });
    }
    const guideStrands = scalp.slice(0, guides);
    const strands = scalp.slice(guides);
    for (const s of strands) {
        const d = guideStrands.map((g, i) => ({ i, d: len(sub(g.root, s.root)) })).sort((a, b) => a.d - b.d).slice(0, 3);
        const w = d.map((x) => 1 / (x.d * x.d + 1e-4));
        const sum = w.reduce((a, b) => a + b, 0);
        s.guides = d.map((x) => x.i);
        s.weights = w.map((x) => x / sum);
    }
    return { strands, guideStrands };
}

function buildGeometry(strands: Strand[], segments: number, radius: number): BakedGeometry {
    const verts: number[] = [], indices: number[] = [];
    const scratch = new DataView(new ArrayBuffer(4));
    const bits = (a: number[]): number => { let v = 0; for (let k = 0; k < 4; k++) v |= (a[k] ?? 0) << (8 * k); return v >>> 0; };
    const asFloat = (u: number): number => { scratch.setUint32(0, u, true); return scratch.getFloat32(0, true); };
    for (const s of strands) {
        const base = verts.length / 16;
        let previous: { t: V3; u: V3 } | undefined;
        const q = s.weights.map((w) => Math.round(w * 255));
        q[0] = q[0]! + (255 - q.reduce((a, b) => a + b, 0));
        for (let r = 0; r <= segments; r++) {
            const p = s.points[r]!;
            // Bisect unit directions: scalp projection can make consecutive segments very different lengths.
            const incoming = r ? sub(p, s.points[r - 1]!) : sub(s.points[1]!, p);
            const outgoing = r < segments ? sub(s.points[r + 1]!, p) : incoming;
            const t = norm(add(norm(incoming), norm(outgoing)));
            // Carry the cross-section along the strand. Picking a fresh axis at every ring twists the tube near poles.
            const start = previous ? qrot(qfromTo(previous.t, t), previous.u) : cross(t, Math.abs(t[2]) < 0.98 ? [0, 0, 1] : [1, 0, 0]);
            const v = norm(cross(t, start)), u = cross(v, t);
            previous = { t, u };
            // At tight bends keep each tilted ring on its own side of both adjacent segment midpoints.
            const tilt = len(cross(t, norm(incoming)));
            const clearance = tilt > 0 ? 0.5 * Math.min(len(incoming), len(outgoing)) / tilt : Infinity;
            const radiusHere = Math.min(radius * (1 - 0.6 * (r / segments)), clearance);
            const jointIds = s.guides.map((g) => 1 + g * (segments + 1) + r);
            for (let k = 0; k < 3; k++) {
                const phi = (k / 3) * Math.PI * 2 + Math.PI / 2;
                const nrm = add(mul(u, Math.cos(phi)), mul(v, Math.sin(phi)));
                const pos = add(p, mul(nrm, radiusHere));
                verts.push(pos[0], pos[1], pos[2], nrm[0], nrm[1], nrm[2], k / 3, r / segments, t[0], t[1], t[2], 1, radiusHere, 0, asFloat(bits(jointIds)), asFloat(bits(q)));
            }
        }
        for (let r = 0; r < segments; r++) {
            for (let k = 0; k < 3; k++) {
                const k1 = (k + 1) % 3;
                const a = base + r * 3 + k, b = base + r * 3 + k1, c = base + (r + 1) * 3 + k, d = base + (r + 1) * 3 + k1;
                indices.push(a, b, c, b, d, c);
            }
        }
    }
    const f = new Float32Array(verts);
    const min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9];
    for (let i = 0; i < f.length; i += 16) for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c]!, f[i + c]!); max[c] = Math.max(max[c]!, f[i + c]!); }
    return new BakedGeometry(f, new Uint32Array(indices), min, max);
}

/** Strand hair on a humanoid's head with a guide simulation and three LODs. */
export class Hair {
    readonly root = new Group();
    /** The LOD meshes: all strands, a quarter of them wider, and a few dozen cards. */
    readonly meshes: SkinnedMesh[] = [];
    /** Number of strands of each LOD. */
    readonly strandCounts: number[] = [];
    /** Index of the LOD shown now. */
    lod = 0;
    /** Distances (m) at which the LOD changes. */
    lodDistance: [number, number] = [3, 8];
    /** Gravity on the hair (m/s^2). */
    gravity = 9.8;
    /** Velocity damping per second. */
    damping = 0.9;
    /** Wind as a force (m/s^2, model space). */
    wind: V3 = [0, 0, 0];
    /** Set false to keep the hair at LOD 0. */
    autoLod = true;
    readonly animator: Animator;
    private readonly guideCount: number;
    private readonly segments: number;
    private readonly restPoints: V3[][];
    private readonly restLen: number[][];
    private readonly p: V3[][];
    private readonly prev: V3[][];
    private readonly skeletonHair: Skeleton;
    private readonly local: Float32Array;
    private readonly head: number;
    private readonly headM = new Matrix4();
    private readonly headInv = new Matrix4();
    private readonly tmp = new Vector3();
    private lastRoot: [number, number, number] | null = null;
    private lastYaw = 0;
    private elapsed = 0;

    constructor(private readonly h: Humanoid, options: HairOptions = {}) {
        const segments = this.segments = options.segments ?? 6;
        const guides = this.guideCount = options.guides ?? 36;
        const strandsCount = options.strands ?? 1200;
        if (![segments, guides, strandsCount].every(v => Number.isSafeInteger(v) && v > 0) || guides > 40 || guides * (segments + 1) > 255) {
            throw new RangeError("Hair needs positive integer counts, guides <= 40 and guides * (segments + 1) <= 255 for packed joint IDs");
        }
        const rnd = rng(options.seed ?? 7);
        const { strands, guideStrands } = makeStrands(strandsCount, guides, segments, options.style ?? "bob", rnd, options.sweepBack ?? 0);
        this.restPoints = guideStrands.map((g) => g.points);
        this.restLen = this.restPoints.map((pts) => pts.slice(1).map((q, i) => len(sub(q, pts[i]!))));
        this.p = this.restPoints.map((pts) => pts.map((q) => [...q] as V3));
        this.prev = this.restPoints.map((pts) => pts.map((q) => [...q] as V3));
        this.head = humanoidJoint("head");

        // the skeleton of the hair: joint 0 at the origin, then one chain of segments + 1 joints per guide
        const names = ["hair"], parents = [-1], rest: number[] = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
        const inverseBind: number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        guideStrands.forEach((g, gi) => {
            g.points.forEach((q, r) => {
                names.push(`g${gi}.${r}`);
                parents.push(r === 0 ? 0 : names.length - 2);
                const d = r === 0 ? q : sub(q, g.points[r - 1]!);
                rest.push(d[0], d[1], d[2], 0, 0, 0, 1, 1, 1, 1);
                inverseBind.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -q[0], -q[1], -q[2], 1);
            });
        });
        this.skeletonHair = new Skeleton(names, parents, rest);
        const skin = new Skin(this.skeletonHair, names.map((_, i) => i), new Float32Array(inverseBind));
        this.animator = new Animator(this.skeletonHair, []);
        this.animator.update(0);
        this.local = new Float32Array(names.length * 10);

        const color = options.color ?? 0x4a3020;
        const material = options.material ?? new HairMaterial({ baseColor: new Color(color) });
        const levels: Array<[number, number]> = [[1, 0.0011], [4, 0.0024], [16, 0.006]];
        for (const [stride, radius] of levels) {
            const subset = strands.filter((_, i) => i % stride === 0);
            const geometry = new DeformedGeometry(buildGeometry(subset, segments, radius), null, 0.4);
            const mesh = new SkinnedMesh(geometry, material, this.animator, skin);
            mesh.name = `hair lod${this.meshes.length}`;
            mesh.castShadow = mesh.receiveShadow = true;   // the strands shadow each other and the head
            mesh.visible = this.meshes.length === 0;
            this.root.add(mesh);
            this.meshes.push(mesh);
            this.strandCounts.push(subset.length);
        }
        h.root.add(this.root);
        this.writePose();
    }

    private writePose(): void {
        const l = this.local;
        const S = this.segments;
        // node 0: identity
        l.set([0, 0, 0, 0, 0, 0, 1, 1, 1, 1], 0);
        for (let g = 0; g < this.guideCount; g++) {
            const pts = this.p[g]!, rest = this.restPoints[g]!;
            const model: Q4[] = [];
            for (let r = 0; r <= S; r++) {
                const a = Math.min(r, S - 1);
                model.push(qfromTo(sub(rest[a + 1]!, rest[a]!), sub(pts[a + 1]!, pts[a]!)));
            }
            for (let r = 0; r <= S; r++) {
                const node = 1 + g * (S + 1) + r;
                const o = node * 10;
                if (r === 0) {
                    l.set([pts[0]![0], pts[0]![1], pts[0]![2], model[0]![0], model[0]![1], model[0]![2], model[0]![3], 1, 1, 1], o);
                } else {
                    const lt = qrot(qinv(model[r - 1]!), sub(pts[r]!, pts[r - 1]!));
                    const lq = qmul(qinv(model[r - 1]!), model[r]!);
                    l.set([lt[0], lt[1], lt[2], lq[0], lq[1], lq[2], lq[3], 1, 1, 1], o);
                }
            }
        }
        this.animator.writeLocal(this.local);
    }

    /** Steps the simulation and poses the strands; call after the character's pose (and Humanoid.update) are final. */
    update(dt: number, camera?: Camera): void {
        dt = Math.min(dt, 1 / 20);
        if (dt <= 0) return;
        this.elapsed += dt;
        const an = this.h.animator;
        an.boneMatrix(this.head, this.headM);
        this.headInv.copy(this.headM).invert();
        const restHead = HUMANOID_REST_HEAD;
        const S = this.segments;
        // the motion of the character through the world makes the hair lag: shift the particles against it (in model space)
        const root = this.h.root;
        const yaw = root.rotation.y;
        let dx = 0, dz = 0, dyaw = 0;
        if (this.lastRoot) {
            const wx = root.position.x - this.lastRoot[0], wz = root.position.z - this.lastRoot[2];
            const c = Math.cos(yaw), s = Math.sin(yaw);
            dx = c * wx - s * wz; dz = s * wx + c * wz;      // world -> model
            dyaw = Math.atan2(Math.sin(yaw - this.lastYaw), Math.cos(yaw - this.lastYaw));
        }
        this.lastRoot = [root.position.x, root.position.y, root.position.z];
        this.lastYaw = yaw;
        const cy = Math.cos(-dyaw * 0.7), sy = Math.sin(-dyaw * 0.7);
        const damp = Math.pow(this.damping, dt * 60 / 60);
        const e = this.headM.elements;
        for (let g = 0; g < this.guideCount; g++) {
            const pts = this.p[g]!, prv = this.prev[g]!, rest = this.restPoints[g]!, lens = this.restLen[g]!;
            // target of each particle: the hairstyle carried by the head
            const targets: V3[] = rest.map((q) => {
                const x = q[0] - restHead[0], y = q[1] - restHead[1], z = q[2] - restHead[2];
                return [e[0]! * x + e[4]! * y + e[8]! * z + e[12]!, e[1]! * x + e[5]! * y + e[9]! * z + e[13]!, e[2]! * x + e[6]! * y + e[10]! * z + e[14]!] as V3;
            });
            pts[0] = targets[0]!; prv[0] = targets[0]!;
            for (let r = 1; r <= S; r++) {
                const t = r / S;
                const stiff = 1 - Math.exp(-dt * (38 * (1 - t) * (1 - t) + 2.5));
                const q = pts[r]!, o = prv[r]!;
                // inertia of the character
                let x = q[0] - dx * 0.85, y = q[1], z = q[2] - dz * 0.85;
                const rx = x * cy - z * sy, rz = x * sy + z * cy;
                x = rx; z = rz;
                const ox = o[0] - dx * 0.85, oz = o[2] - dz * 0.85;
                const vx = (x - ox) * damp, vy = (y - o[1]) * damp, vz = (z - oz) * damp;
                let nx = x + vx + this.wind[0] * dt * dt, ny = y + vy - this.gravity * dt * dt + this.wind[1] * dt * dt, nz = z + vz + this.wind[2] * dt * dt;
                const tg = targets[r]!;
                nx += (tg[0] - nx) * stiff; ny += (tg[1] - ny) * stiff; nz += (tg[2] - nz) * stiff;
                prv[r] = [x, y, z];
                pts[r] = [nx, ny, nz];
            }
            for (let it = 0; it < 3; it++) {
                for (let r = 1; r <= S; r++) {
                    const a = pts[r - 1]!, b = pts[r]!;
                    const d = sub(b, a), dl = len(d) || 1e-6;
                    const corr = mul(d, (dl - lens[r - 1]!) / dl);
                    if (r === 1) pts[r] = sub(b, corr);
                    else { pts[r - 1] = add(a, mul(corr, 0.5)); pts[r] = sub(b, mul(corr, 0.5)); }
                }
                // collision: stay outside the head ellipsoid (head space)
                for (let r = 1; r <= S; r++) {
                    const q = pts[r]!;
                    this.tmp.set(q[0], q[1], q[2]).applyMatrix4(this.headInv);
                    const lx = (this.tmp.x - (HEAD_CENTER[0] - restHead[0])) / (HEAD_RADII[0] * 1.06);
                    const ly = (this.tmp.y - (HEAD_CENTER[1] - restHead[1])) / (HEAD_RADII[1] * 1.06);
                    const lz = (this.tmp.z - (HEAD_CENTER[2] - restHead[2])) / (HEAD_RADII[2] * 1.06);
                    const l = Math.hypot(lx, ly, lz);
                    if (l < 1) {
                        this.tmp.set((lx / l) * HEAD_RADII[0] * 1.06 + (HEAD_CENTER[0] - restHead[0]), (ly / l) * HEAD_RADII[1] * 1.06 + (HEAD_CENTER[1] - restHead[1]), (lz / l) * HEAD_RADII[2] * 1.06 + (HEAD_CENTER[2] - restHead[2])).applyMatrix4(this.headM);
                        pts[r] = [this.tmp.x, this.tmp.y, this.tmp.z];
                    }
                }
            }
        }
        this.writePose();
        if (camera && this.autoLod) {
            const c = camera.position;
            const rp = root.position;
            const d = Math.hypot(c.x - rp.x, c.y - rp.y - 1.6, c.z - rp.z);
            const next = d < this.lodDistance[0] ? 0 : d < this.lodDistance[1] ? 1 : 2;
            const edge = this.lod === 0 ? this.lodDistance[0] : this.lod === 1 ? (next === 0 ? this.lodDistance[0] * 0.9 : this.lodDistance[1]) : this.lodDistance[1] * 0.9;
            if (next !== this.lod && (next > this.lod ? d > edge : d < edge)) this.setLod(next);
        }
    }

    /** Shows LOD `level` (0 all strands, 1 a quarter, 2 cards). */
    setLod(level: number): void {
        this.lod = level;
        this.meshes.forEach((m, i) => { m.visible = i === level; });
    }

    dispose(): void {
        for (const m of this.meshes) m.deformedGeometry.dispose();
        this.animator.dispose();
        this.h.root.remove(this.root);
    }
}
