import { Animator, DeformedGeometry, Skeleton, Skin, SkinnedMesh } from "../anim";
import { BakedGeometry } from "../assets/gltf";
import type { Camera } from "../scene";
import { Group } from "../scene";
import type { Material } from "../scene/material";
import { add, cross, len, mul, norm, qfromTo, qinv, qmul, qrot, sub } from "./qmath";
import type { Q4, V3 } from "./qmath";

/** Equal-length polylines in local metres. The first guideCount lines drive the others. */
export interface HairOptions {
    strands: readonly (readonly V3[])[];
    guideCount: number;
    /** Tube radius in metres. */
    radius: number;
    material: Material;
    /** Optional local collision projection in metres, applied after each constraint pass. */
    project?: (point: V3) => V3;
}
interface Strand { points: V3[]; guides: number[]; weights: number[] }

function buildGeometry(strands: Strand[], segments: number, radius: number): BakedGeometry {
    const verts: number[] = [], indices: number[] = [];
    const packed: number[] = [];
    const bits = (a: number[]): number => { let v = 0; for (let k = 0; k < 4; k++) v |= (a[k] ?? 0) << (8 * k); return v >>> 0; };
    for (const s of strands) {
        const base = verts.length / 16;
        let previous: { t: V3; u: V3 } | undefined;
        const q = s.weights.map((w) => Math.round(w * 255));
        q[0] = q[0]! + (255 - q.reduce((a, b) => a + b, 0));
        for (let r = 0; r <= segments; r++) {
            const p = s.points[r]!;
            // Bisect unit directions: bends can make consecutive segments very different lengths.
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
            const radiusHere = Math.min(radius, clearance);
            const jointIds = s.guides.map((g) => 1 + g * (segments + 1) + r);
            for (let k = 0; k < 3; k++) {
                const phi = (k / 3) * Math.PI * 2 + Math.PI / 2;
                const nrm = add(mul(u, Math.cos(phi)), mul(v, Math.sin(phi)));
                const pos = add(p, mul(nrm, radiusHere));
                verts.push(pos[0], pos[1], pos[2], nrm[0], nrm[1], nrm[2], k / 3, r / segments, t[0], t[1], t[2], 1, radiusHere, 0, 0, 0);
                packed.push(bits(jointIds), bits(q));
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
    const f = new Float32Array(verts), words = new Uint32Array(f.buffer);
    // Joint bytes may look like a floating-point NaN; never convert them to JS floats.
    for (let i = 0; i < packed.length; i += 2) {
        words[8 * i + 14] = packed[i]!;
        words[8 * i + 15] = packed[i + 1]!;
    }
    const min = [1e9, 1e9, 1e9], max = [-1e9, -1e9, -1e9];
    for (let i = 0; i < f.length; i += 16) for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c]!, f[i + c]!); max[c] = Math.max(max[c]!, f[i + c]!); }
    return new BakedGeometry(f, new Uint32Array(indices), min, max);
}

/** Simulates project-supplied strands in local space. Attach root to any node. */
export class Hair {
    readonly root = new Group();
    /** The LOD meshes: all strands, a quarter of them wider, and every sixteenth. */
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
    private readonly project?: (point: V3) => V3;

    constructor(options: HairOptions) {
        const { radius, material, guideCount: guides } = options;
        const count = options.strands[0]?.length ?? 0;
        if (!material || !(radius > 0 && Number.isFinite(radius)) || count < 2 || !Number.isInteger(guides) ||
            guides < 1 || guides > options.strands.length || guides * count > 255) {
            throw new RangeError("expected material, radius > 0, strands and 1..255 packed guide joints");
        }
        this.project = options.project;
        const segments = this.segments = count - 1;
        this.guideCount = guides;
        const strands: Strand[] = options.strands.map((line, i) => {
            if (line.length !== count || !line.every((p, j) => p.length === 3 && p.every(Number.isFinite) &&
                (!j || len(sub(p, line[j - 1]!)) > 1e-7) && (j < 2 || len(add(norm(sub(p, line[j - 1]!)), norm(sub(line[j - 1]!, line[j - 2]!)))) > 1e-6))) {
                throw new RangeError(`invalid strand ${i}: unequal point counts, non-finite coordinates, zero edge or reversal`);
            }
            const points = line.map(p => [...p] as V3);
            if (i < guides) return { points, guides: [i], weights: [1] };
            const near = options.strands.slice(0, guides).map((g, index) => ({ index, d: len(sub(g[0]!, points[0]!)) }))
                .sort((a, b) => a.d - b.d).slice(0, 4);
            const weights = near.map(g => 1 / Math.max(1e-8, g.d));
            const sum = weights.reduce((a, b) => a + b);
            return { points, guides: near.map(g => g.index), weights: weights.map(w => w / sum) };
        });
        const guideStrands = strands.slice(0, guides);
        this.restPoints = guideStrands.map((g) => g.points);
        this.restLen = this.restPoints.map((pts) => pts.slice(1).map((q, i) => len(sub(q, pts[i]!))));
        this.p = this.restPoints.map((pts) => pts.map((q) => [...q] as V3));
        this.prev = this.restPoints.map((pts) => pts.map((q) => [...q] as V3));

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
        const levels: Array<[number, number]> = [[1, radius], [4, radius * 2], [16, radius * 4]];
        for (const [stride, radius] of levels) {
            const subset = strands.filter((_, i) => i % stride === 0);
            const geometry = new DeformedGeometry(buildGeometry(subset, segments, radius), null, 0.4);
            const mesh = new SkinnedMesh(geometry, material, this.animator, skin);
            mesh.name = `hair lod${this.meshes.length}`;
            mesh.castShadow = mesh.receiveShadow = true;   // the strands shadow each other
            mesh.visible = this.meshes.length === 0;
            this.root.add(mesh);
            this.meshes.push(mesh);
            this.strandCounts.push(subset.length);
        }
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

    /** Step in seconds. Wind and gravity are local; camera distance is measured in world metres. */
    update(dt: number, camera?: Camera): void {
        if (!(dt > 0)) return;
        dt = Math.min(dt, 1 / 20);
        const S = this.segments, damp = Math.pow(this.damping, dt);
        for (let g = 0; g < this.guideCount; g++) {
            const pts = this.p[g]!, prv = this.prev[g]!, targets = this.restPoints[g]!, lens = this.restLen[g]!;
            pts[0] = targets[0]!; prv[0] = targets[0]!;
            for (let r = 1; r <= S; r++) {
                const t = r / S;
                const stiff = 1 - Math.exp(-dt * (38 * (1 - t) * (1 - t) + 2.5));
                const q = pts[r]!, o = prv[r]!;
                const [x, y, z] = q;
                const vx = (x - o[0]) * damp, vy = (y - o[1]) * damp, vz = (z - o[2]) * damp;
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
                if (this.project) for (let r = 1; r <= S; r++) pts[r] = this.project(pts[r]!);
            }
        }
        this.writePose();
        if (camera && this.autoLod) {
            const d = camera.getWorldPosition().distanceTo(this.root.getWorldPosition());
            const next = d < this.lodDistance[0] ? 0 : d < this.lodDistance[1] ? 1 : 2;
            const edge = this.lod === 0 ? this.lodDistance[0] : this.lod === 1 ? (next === 0 ? this.lodDistance[0] * 0.9 : this.lodDistance[1]) : this.lodDistance[1] * 0.9;
            if (next !== this.lod && (next > this.lod ? d > edge : d < edge)) this.setLod(next);
        }
    }

    /** Shows LOD `level` (0 all strands, 1 a quarter, 2 a sixteenth). */
    setLod(level: number): void {
        if (!Number.isInteger(level) || !this.meshes[level]) throw new RangeError("invalid strand LOD");
        this.lod = level;
        this.meshes.forEach((m, i) => { m.visible = i === level; });
    }

    dispose(): void {
        for (const m of this.meshes) m.deformedGeometry.dispose();
        this.animator.dispose();
        this.skeletonHair.dispose();
        this.root.parent?.remove(this.root);
    }
}
