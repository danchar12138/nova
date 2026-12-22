import { BufferAttribute, BufferGeometry, Mesh } from "../scene";
import type { Material } from "../scene";
import { Vector3 } from "../math";

/** A sphere the cloth is pushed out of: `center` in world space and `radius`, both in m. */
export interface SphereCollider { center: [number, number, number]; radius: number }

/** Options of a {@link Cloth}: size, grid resolution, material and where it hangs. */
export interface ClothOptions {
    /** Cloth size in m (width along x, height along -y at rest) and grid resolution. */
    width: number;
    height: number;
    columns?: number;
    rows?: number;
    material: Material;
    /** Place of the top left corner (world, m); the cloth hangs down from there in the plane facing +z. */
    origin?: [number, number, number];
}

/**
 * A position based dynamics cloth on a `columns` x `rows` particle grid; add `mesh` to the scene, pin some particles and call `update(dt)` every frame.
 *
 * @example
 * const grid = new Cloth({ width: 1, height: 1, material });
 * grid.pin(0, [0, 0, 0]);
 */
export class Cloth {
    readonly mesh: Mesh;
    readonly geometry: BufferGeometry;
    readonly columns: number;
    readonly rows: number;
    /** Particle positions (x, y, z per particle, row major from the top left). */
    readonly positions: Float32Array;
    private readonly previous: Float32Array;
    private readonly inverseMass: Float32Array;
    private readonly pinTarget = new Map<number, [number, number, number]>();
    private readonly constraints: Array<[number, number, number, number]> = [];      // a, b, rest length, stiffness
    /** Spheres the cloth is pushed out of; update their centers every frame when the body moves. */
    colliders: SphereCollider[] = [];
    gravity = 9.8;
    /** Velocity kept per second (1 = no damping). */
    damping = 0.6;
    /** Wind as an acceleration (m/s^2). */
    wind: [number, number, number] = [0, 0, 0];
    /** Constraint iterations per step. */
    iterations = 6;
    /** Friction on colliders, 0..1. */
    friction = 0.3;

    constructor(options: ClothOptions) {
        const cols = this.columns = options.columns ?? 24, rows = this.rows = options.rows ?? 24;
        if (!options.material || ![rows, cols].every(n => Number.isInteger(n) && n >= 2) ||
            ![options.width, options.height].every(x => Number.isFinite(x) && x > 0)) throw new RangeError("expected material and positive cloth dimensions on at least a 2x2 grid");
        const n = cols * rows;
        this.positions = new Float32Array(n * 3);
        this.previous = new Float32Array(n * 3);
        this.inverseMass = new Float32Array(n).fill(1);
        const o = options.origin ?? [0, 0, 0];
        for (let j = 0; j < rows; j++) {
            for (let i = 0; i < cols; i++) {
                const k = (j * cols + i) * 3;
                this.positions[k] = o[0] + (i / (cols - 1)) * options.width;
                this.positions[k + 1] = o[1] - (j / (rows - 1)) * options.height;
                this.positions[k + 2] = o[2];
            }
        }
        this.previous.set(this.positions);
        const rest = (a: number, b: number): number => Math.hypot(this.positions[a * 3]! - this.positions[b * 3]!, this.positions[a * 3 + 1]! - this.positions[b * 3 + 1]!, this.positions[a * 3 + 2]! - this.positions[b * 3 + 2]!);
        const link = (a: number, b: number, k: number): void => { this.constraints.push([a, b, rest(a, b), k]); };
        for (let j = 0; j < rows; j++) {
            for (let i = 0; i < cols; i++) {
                const a = j * cols + i;
                if (i + 1 < cols) link(a, a + 1, 1);                       // stretch
                if (j + 1 < rows) link(a, a + cols, 1);
                if (i + 1 < cols && j + 1 < rows) { link(a, a + cols + 1, 0.6); link(a + 1, a + cols, 0.6); }   // shear
                if (i + 2 < cols) link(a, a + 2, 0.25);                    // bend
                if (j + 2 < rows) link(a, a + 2 * cols, 0.25);
            }
        }
        this.geometry = new BufferGeometry();
        this.geometry.setAttribute("position", new BufferAttribute(new Float32Array(this.positions), 3));
        this.geometry.setAttribute("normal", new BufferAttribute(new Float32Array(n * 3), 3));
        const uv = new Float32Array(n * 2);
        for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) { uv[(j * cols + i) * 2] = i / (cols - 1); uv[(j * cols + i) * 2 + 1] = j / (rows - 1); }
        this.geometry.setAttribute("uv", new BufferAttribute(uv, 2));
        const idx: number[] = [];
        for (let j = 0; j + 1 < rows; j++) {
            for (let i = 0; i + 1 < cols; i++) {
                const a = j * cols + i, b = a + 1, c = a + cols, d = c + 1;
                idx.push(a, c, b, b, c, d);
            }
        }
        this.geometry.setIndex(idx);
        const material = options.material;
        this.mesh = new Mesh(this.geometry, material);
        this.mesh.name = "cloth";
        this.mesh.castShadow = true;
        this.mesh.receiveShadow = true;
        this.refreshMesh();
    }

    /** Pins particle `index` at `position` (world); null releases it. Call every frame for a pin that moves. */
    pin(index: number, position: [number, number, number] | null): void {
        if (position) { this.pinTarget.set(index, position); this.inverseMass[index] = 0; }
        else { this.pinTarget.delete(index); this.inverseMass[index] = 1; }
    }
    /** Pins every particle of the top row; `positions(i)` gives the place of column `i`. */
    pinTopRow(positions: (column: number) => [number, number, number]): void {
        for (let i = 0; i < this.columns; i++) this.pin(i, positions(i));
    }

    /** One step. Large steps are split to stay stable. */
    update(dt: number): void {
        const steps = Math.max(1, Math.min(4, Math.ceil(dt / (1 / 120))));
        const h = dt / steps;
        for (let s = 0; s < steps; s++) this.step(h);
        this.refreshMesh();
    }

    private step(h: number): void {
        const p = this.positions, q = this.previous, inv = this.inverseMass;
        const damp = Math.pow(this.damping, h);
        for (const [i, t] of this.pinTarget) { p[i * 3] = t[0]; p[i * 3 + 1] = t[1]; p[i * 3 + 2] = t[2]; q[i * 3] = t[0]; q[i * 3 + 1] = t[1]; q[i * 3 + 2] = t[2]; }
        for (let i = 0; i < p.length / 3; i++) {
            if (inv[i] === 0) continue;
            for (let a = 0; a < 3; a++) {
                const k = i * 3 + a;
                const v = (p[k]! - q[k]!) * damp;
                q[k] = p[k]!;
                p[k] = p[k]! + v + (a === 1 ? -this.gravity : 0) * h * h + this.wind[a]! * h * h;
            }
        }
        for (let it = 0; it < this.iterations; it++) {
            for (const [a, b, len, k] of this.constraints) {
                const wa = inv[a]!, wb = inv[b]!;
                if (wa + wb === 0) continue;
                const dx = p[b * 3]! - p[a * 3]!, dy = p[b * 3 + 1]! - p[a * 3 + 1]!, dz = p[b * 3 + 2]! - p[a * 3 + 2]!;
                const d = Math.hypot(dx, dy, dz) || 1e-9;
                const c = ((d - len) / d) * k / (wa + wb);
                p[a * 3] = p[a * 3]! + dx * c * wa; p[a * 3 + 1] = p[a * 3 + 1]! + dy * c * wa; p[a * 3 + 2] = p[a * 3 + 2]! + dz * c * wa;
                p[b * 3] = p[b * 3]! - dx * c * wb; p[b * 3 + 1] = p[b * 3 + 1]! - dy * c * wb; p[b * 3 + 2] = p[b * 3 + 2]! - dz * c * wb;
            }
            for (const col of this.colliders) {
                const r = col.radius + 0.004;
                for (let i = 0; i < p.length / 3; i++) {
                    if (inv[i] === 0) continue;
                    const dx = p[i * 3]! - col.center[0], dy = p[i * 3 + 1]! - col.center[1], dz = p[i * 3 + 2]! - col.center[2];
                    const d2 = dx * dx + dy * dy + dz * dz;
                    if (d2 >= r * r) continue;
                    const d = Math.sqrt(d2) || 1e-9, f = r / d;
                    const nx = col.center[0] + dx * f, ny = col.center[1] + dy * f, nz = col.center[2] + dz * f;
                    // friction: the push-out also slows the tangential motion a little
                    p[i * 3] = nx; p[i * 3 + 1] = ny; p[i * 3 + 2] = nz;
                    q[i * 3] = q[i * 3]! + (p[i * 3]! - q[i * 3]!) * this.friction;
                    q[i * 3 + 1] = q[i * 3 + 1]! + (p[i * 3 + 1]! - q[i * 3 + 1]!) * this.friction;
                    q[i * 3 + 2] = q[i * 3 + 2]! + (p[i * 3 + 2]! - q[i * 3 + 2]!) * this.friction;
                }
            }
            for (const [i, t] of this.pinTarget) { p[i * 3] = t[0]; p[i * 3 + 1] = t[1]; p[i * 3 + 2] = t[2]; }
        }
    }

    private refreshMesh(): void {
        const pos = this.geometry.attributes.position!;
        pos.array.set(this.positions);
        this.geometry.computeVertexNormals();
        this.geometry.version++;
        this.geometry.boundingBox = null;
        this.geometry.boundingSphere = null;
    }
}
