// Destruction (PLAN 12.15, P12): precomputed Voronoi fracture of a box into convex pieces, simulated by Jolt as convex hull rigid bodies. The fracture
// (`voronoiFracture`) is a pure function: random sites inside the box (optionally clustered around a focus point), each cell is the box clipped by the
// bisector planes of its nearest neighbor sites; all faces use the object's material (cut faces get a coarser uv scale).
// `Destructible` shows the intact object until `shatter()` (or a hard enough impact) swaps it for the pieces.
import { Quaternion, Vector3 } from "../math";
import { BoxGeometry } from "../scene/geometries";
import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import type { Material } from "../scene/material";
import { Mesh } from "../scene/mesh";
import type { Object3D } from "../scene/object3d";
import type { Contact, Physics, RigidBody, Vec3 } from "../physics";
import { Random } from "../random";

/** One convex piece of a fractured box, in coordinates relative to its own center. */
export interface FracturePiece {
    /** Center of the piece in the box's local space (the box is centered at the origin). */
    center: Vec3;
    /** Volume, cubic meters. */
    volume: number;
    /** The vertices of the convex hull, x y z each, relative to `center`. */
    hull: number[];
    /** Geometry with flat shaded faces; the outer surface triangles come first, then the cut faces. */
    geometry: BufferGeometry;
    /** Index of the first cut face triangle index (outer faces come first). */
    innerStart: number;
}

function seeded(seed: number): () => number {
    let s = seed >>> 0 || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

type Plane = [number, number, number, number];   // n.x, n.y, n.z, d: inside is n.x <= d

function intersect3(a: Plane, b: Plane, c: Plane): Vec3 | null {
    const det = a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
    if (Math.abs(det) < 1e-9) return null;
    const x = (a[3] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[3] * c[2] - b[2] * c[3]) + a[2] * (b[3] * c[1] - b[1] * c[3])) / det;
    const y = (a[0] * (b[3] * c[2] - b[2] * c[3]) - a[3] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[3] - b[3] * c[0])) / det;
    const z = (a[0] * (b[1] * c[3] - b[3] * c[1]) - a[1] * (b[0] * c[3] - b[3] * c[0]) + a[3] * (b[0] * c[1] - b[1] * c[0])) / det;
    return [x, y, z];
}

/**
 * Fractures a box (half extents `halfExtents`, centered at the origin) into about `count` convex pieces.
 *
 * @param focus Point (box local space) around which the pieces are smaller, e.g. where it will be hit.
 */
export function voronoiFracture(halfExtents: Vec3, count: number, seed = 1, focus?: Vec3): FracturePiece[] {
    const rand = seeded(seed * 2654435761);
    const [hx, hy, hz] = halfExtents;
    const sites: Vec3[] = [];
    for (let i = 0; i < count; i++) {
        let p: Vec3;
        if (focus && i % 2 === 0) {
            const r = Math.pow(rand(), 1.6) * Math.min(hx, hy, hz) * 1.6;
            const a = rand() * Math.PI * 2, b = Math.acos(2 * rand() - 1);
            p = [focus[0] + r * Math.sin(b) * Math.cos(a), focus[1] + r * Math.sin(b) * Math.sin(a), focus[2] + r * Math.cos(b)];
            p = [Math.max(-hx, Math.min(hx, p[0])), Math.max(-hy, Math.min(hy, p[1])), Math.max(-hz, Math.min(hz, p[2]))];
        } else p = [(rand() * 2 - 1) * hx, (rand() * 2 - 1) * hy, (rand() * 2 - 1) * hz];
        sites.push(p);
    }
    const boxPlanes: Plane[] = [[1, 0, 0, hx], [-1, 0, 0, hx], [0, 1, 0, hy], [0, -1, 0, hy], [0, 0, 1, hz], [0, 0, -1, hz]];
    const pieces: FracturePiece[] = [];
    for (let i = 0; i < sites.length; i++) {
        const s = sites[i]!;
        // The nearest neighbors give the bisector planes (enough for the Voronoi cell inside a box).
        const order = sites.map((q, j) => ({ j, d: (q[0] - s[0]) ** 2 + (q[1] - s[1]) ** 2 + (q[2] - s[2]) ** 2 })).filter((e) => e.j !== i).sort((a, b) => a.d - b.d).slice(0, 16);
        const planes: Plane[] = [...boxPlanes];
        for (const { j } of order) {
            const q = sites[j]!;
            const n: Vec3 = [q[0] - s[0], q[1] - s[1], q[2] - s[2]];
            const d = ((q[0] * q[0] + q[1] * q[1] + q[2] * q[2]) - (s[0] * s[0] + s[1] * s[1] + s[2] * s[2])) / 2;
            planes.push([n[0], n[1], n[2], d]);
        }
        // Vertices: every triple of planes whose intersection satisfies all half spaces.
        const verts: Vec3[] = [];
        const eps = 1e-6;
        for (let a = 0; a < planes.length; a++) {
            for (let b = a + 1; b < planes.length; b++) {
                for (let c = b + 1; c < planes.length; c++) {
                    const v = intersect3(planes[a]!, planes[b]!, planes[c]!);
                    if (!v) continue;
                    let ok = true;
                    for (let k = 0; k < planes.length && ok; k++) {
                        const pl = planes[k]!;
                        const len = Math.hypot(pl[0], pl[1], pl[2]);
                        if ((pl[0] * v[0] + pl[1] * v[1] + pl[2] * v[2] - pl[3]) / len > eps * 10) ok = false;
                    }
                    if (!ok) continue;
                    if (!verts.some((w) => Math.abs(w[0] - v[0]) < 1e-5 && Math.abs(w[1] - v[1]) < 1e-5 && Math.abs(w[2] - v[2]) < 1e-5)) verts.push(v);
                }
            }
        }
        if (verts.length < 4) continue;
        const center: Vec3 = [0, 0, 0];
        for (const v of verts) { center[0] += v[0] / verts.length; center[1] += v[1] / verts.length; center[2] += v[2] / verts.length; }
        // Faces per plane, outer ones first.
        const pos: number[] = [], nor: number[] = [], uv: number[] = [];
        const outerIdx: number[] = [], innerIdx: number[] = [];
        let volume = 0;
        const faceOrder = planes.map((_, k) => k);
        for (const k of faceOrder) {
            const pl = planes[k]!;
            const len = Math.hypot(pl[0], pl[1], pl[2]);
            const nx = pl[0] / len, ny = pl[1] / len, nz = pl[2] / len;
            const face = verts.filter((v) => Math.abs((pl[0] * v[0] + pl[1] * v[1] + pl[2] * v[2] - pl[3]) / len) < 1e-4);
            if (face.length < 3) continue;
            const fc: Vec3 = [0, 0, 0];
            for (const v of face) { fc[0] += v[0] / face.length; fc[1] += v[1] / face.length; fc[2] += v[2] / face.length; }
            // Basis in the plane; sort counter clockwise seen from outside.
            const ref: Vec3 = Math.abs(nx) < 0.9 ? [1, 0, 0] : [0, 1, 0];
            let ux = ny * ref[2] - nz * ref[1], uy = nz * ref[0] - nx * ref[2], uz = nx * ref[1] - ny * ref[0];
            const ul = Math.hypot(ux, uy, uz);
            ux /= ul; uy /= ul; uz /= ul;
            const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
            face.sort((a, b) => {
                const aa = Math.atan2((a[0] - fc[0]) * vx + (a[1] - fc[1]) * vy + (a[2] - fc[2]) * vz, (a[0] - fc[0]) * ux + (a[1] - fc[1]) * uy + (a[2] - fc[2]) * uz);
                const bb = Math.atan2((b[0] - fc[0]) * vx + (b[1] - fc[1]) * vy + (b[2] - fc[2]) * vz, (b[0] - fc[0]) * ux + (b[1] - fc[1]) * uy + (b[2] - fc[2]) * uz);
                return aa - bb;
            });
            const base = pos.length / 3;
            const outer = k < 6;
            for (const w of face) {
                const px = w[0] - center[0], py = w[1] - center[1], pz = w[2] - center[2];
                pos.push(px, py, pz);
                nor.push(nx, ny, nz);
                // Outer faces: box mapping uv; cut faces: plane coordinates.
                uv.push(outer ? (w[0] * ux + w[1] * uy + w[2] * uz) : (w[0] * ux + w[1] * uy + w[2] * uz) * 1.7, outer ? (w[0] * vx + w[1] * vy + w[2] * vz) : (w[0] * vx + w[1] * vy + w[2] * vz) * 1.7);
            }
            const list = outer ? outerIdx : innerIdx;
            for (let t = 1; t < face.length - 1; t++) {
                list.push(base, base + t, base + t + 1);
                const a = [pos[base * 3]!, pos[base * 3 + 1]!, pos[base * 3 + 2]!], b = [pos[(base + t) * 3]!, pos[(base + t) * 3 + 1]!, pos[(base + t) * 3 + 2]!], c = [pos[(base + t + 1) * 3]!, pos[(base + t + 1) * 3 + 1]!, pos[(base + t + 1) * 3 + 2]!];
                volume += (a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) - a[1]! * (b[0]! * c[2]! - b[2]! * c[0]!) + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!)) / 6;
            }
        }
        const g = new BufferGeometry();
        g.setAttribute("position", new BufferAttribute(new Float32Array(pos), 3));
        g.setAttribute("normal", new BufferAttribute(new Float32Array(nor), 3));
        g.setAttribute("uv", new BufferAttribute(new Float32Array(uv), 2));
        g.setIndex([...outerIdx, ...innerIdx]);
        const hull: number[] = [];
        for (const v of verts) hull.push(v[0] - center[0], v[1] - center[1], v[2] - center[2]);
        pieces.push({ center, volume: Math.abs(volume), hull, geometry: g, innerStart: outerIdx.length });
    }
    return pieces;
}

/** Options of a {@link Destructible}. */
export interface DestructibleOptions {
    physics: Physics;
    /** Where the pieces and the intact object are added. */
    parent: Object3D;
    /** Half extents of the box, meters. Default (1, 1, 1). */
    halfExtents?: Vec3;
    position?: Vec3;
    rotation?: [number, number, number, number];
    /** Approximate number of pieces. Default 32. */
    pieces?: number;
    /**
     * Seed of the fracture pattern and of the spin the pieces get in `shatter()`; same seed, same pieces and same motion (no `Math.random`). Default 1.
     * Give each object its own seed if neighbors should not break the same way.
     */
    seed?: number;
    /** Point (world space) around which pieces are smaller. */
    focus?: Vec3;
    /** Material of the object (and of its pieces). */
    material: Material;
    /** kg/m^3. Default 2400 (concrete). */
    density?: number;
    /** The object is static until it breaks (default true: a wall). */
    fixed?: boolean;
    /** Approach speed (m/s) of another body above which it breaks on impact; 0 = only by `shatter()`. Default 0. */
    breakSpeed?: number;
    friction?: number;
    restitution?: number;
}

/**
 * A box that breaks into Voronoi pieces. The fracture is computed when the object is created.
 *
 * @example
 * const wall = new Destructible({ physics, parent: scene, halfExtents: [2, 1.5, 0.3], position: [0, 1.5, 0], material, breakSpeed: 5 });
 * wall.shatter([0, 1.5, 1], 8);   // or let a fast body hit it
 */
export class Destructible {
    readonly pieces: FracturePiece[];
    readonly meshes: Mesh[] = [];
    readonly bodies: RigidBody[] = [];
    /** Whether the object has broken. */
    broken = false;
    private readonly intact: Mesh;
    private readonly body: RigidBody;
    private readonly unsubscribe: (() => void) | null = null;
    private readonly position: Vec3;
    private readonly rotation: [number, number, number, number];
    private readonly rng: Random;

    constructor(private readonly options: DestructibleOptions) {
        const half = options.halfExtents ?? [1, 1, 1];
        this.position = [...(options.position ?? [0, 0, 0])] as Vec3;
        this.rotation = [...(options.rotation ?? [0, 0, 0, 1])] as [number, number, number, number];
        const q = new Quaternion(...this.rotation);
        let focus: Vec3 | undefined;
        if (options.focus) {
            const f = new Vector3(options.focus[0] - this.position[0], options.focus[1] - this.position[1], options.focus[2] - this.position[2]).applyQuaternion(q.clone().invert());
            focus = [f.x, f.y, f.z];
        }
        this.rng = new Random(Math.imul((options.seed ?? 1) | 0, 0x9e3779b1) ^ 0x5bd1e995);
        this.pieces = voronoiFracture(half, options.pieces ?? 32, options.seed ?? 1, focus);
        this.intact = new Mesh(new BoxGeometry(half[0] * 2, half[1] * 2, half[2] * 2), options.material);
        this.intact.position.set(...this.position);
        this.intact.quaternion.copy(q);
        this.intact.castShadow = true;
        this.intact.receiveShadow = true;
        options.parent.add(this.intact);
        this.body = options.physics.addBody({
            shape: "box", halfExtents: half, motion: options.fixed === false ? "dynamic" : "static", position: this.position, rotation: this.rotation, object: this.intact,
            density: options.density ?? 2400, friction: options.friction ?? 0.6, restitution: options.restitution ?? 0.1, contactEvents: (options.breakSpeed ?? 0) > 0,
        });
        if ((options.breakSpeed ?? 0) > 0) {
            this.unsubscribe = options.physics.onContact((c: Contact) => {
                if (this.broken || c.kind !== "begin") return;
                if ((c.a !== this.body && c.b !== this.body) || c.speed < (options.breakSpeed ?? 0)) return;
                this.shatter(c.point, Math.min(c.speed * 0.8, 14));
            });
        }
    }

    /** Replaces the intact object by its pieces; they fly away from `point` (world space) with up to `speed` m/s. The spin comes from the seeded generator, so the result is reproducible. */
    shatter(point?: Vec3, speed = 6): void {
        if (this.broken) return;
        this.broken = true;
        this.unsubscribe?.();
        const o = this.options;
        const velocity = this.body.state.linearVelocity ?? [0, 0, 0];
        const q = new Quaternion(...this.rotation);
        o.parent.remove(this.intact);
        this.body.remove();
        const p = point ?? this.position;
        for (const piece of this.pieces) {
            const geometry = piece.geometry;
            const mesh = new Mesh(geometry, o.material);
            const local = new Vector3(...piece.center).applyQuaternion(q);
            const world: Vec3 = [this.position[0] + local.x, this.position[1] + local.y, this.position[2] + local.z];
            mesh.position.set(...world);
            mesh.quaternion.copy(q);
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            o.parent.add(mesh);
            const hull = [];
            for (let i = 0; i < piece.hull.length; i += 3) hull.push(piece.hull[i]!, piece.hull[i + 1]!, piece.hull[i + 2]!);
            const body = o.physics.addBody({
                shape: "hull", points: hull, position: world, rotation: this.rotation, motion: "dynamic", object: mesh, density: o.density ?? 2400, friction: o.friction ?? 0.6,
                restitution: o.restitution ?? 0.1, continuous: true,
            });
            const d = new Vector3(world[0] - p[0], world[1] - p[1], world[2] - p[2]);
            const dist = d.length();
            d.normalize();
            const k = speed / (1 + dist * 0.6);
            body.setVelocity([velocity[0]! + d.x * k, velocity[1]! + d.y * k + 0.3 * k, velocity[2]! + d.z * k], [(this.rng.next() - 0.5) * k, (this.rng.next() - 0.5) * k, (this.rng.next() - 0.5) * k]);
            this.meshes.push(mesh);
            this.bodies.push(body);
        }
    }

    /** Removes the pieces (or the intact object) from the scene and the world. */
    dispose(): void {
        this.unsubscribe?.();
        if (!this.broken) { this.options.parent.remove(this.intact); this.body.remove(); }
        for (const m of this.meshes) this.options.parent.remove(m);
        for (const b of this.bodies) b.remove();
        this.meshes.length = 0;
        this.bodies.length = 0;
    }
}
