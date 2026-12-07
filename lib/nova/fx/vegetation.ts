// Vegetation (PLAN 12.15, P12): procedural placement of trees, grass and rocks on a Terrain, drawn as GPU instanced meshes with a wind field.
// Placement is a pure function of the tile (deterministic jittered grid + density / slope / height rules), instances are generated per tile on demand
// and cached; the instanced meshes are refilled when the camera has moved a quarter of a tile. Every species has a detailed mesh for the near
// distance and a few triangles for the rest (geometric level of detail; octahedral impostors are not implemented, see ADR 0015). Instances near the
// camera sway with the wind (a shear of the instance matrix, updated every frame for the nearest ones only).
import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import { DoubleSide, MeshStandardMaterial } from "../scene/material";
import { InstancedMesh } from "../scene/mesh";
import { Object3D } from "../scene/object3d";
import { DataTexture } from "../scene/texture";
import type { Camera } from "../scene/camera";
import type { Terrain } from "./terrain";

// ---- procedural geometry -----------------------------------------------------------------------------------------------------------------------

/** Accumulates triangles (position, normal, uv) into a BufferGeometry. */
class MeshBuilder {
    pos: number[] = [];
    nor: number[] = [];
    uv: number[] = [];
    idx: number[] = [];
    vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number): number {
        this.pos.push(x, y, z);
        this.nor.push(nx, ny, nz);
        this.uv.push(u, v);
        return this.pos.length / 3 - 1;
    }
    tri(a: number, b: number, c: number): void { this.idx.push(a, b, c); }
    build(): BufferGeometry {
        const g = new BufferGeometry();
        g.setAttribute("position", new BufferAttribute(new Float32Array(this.pos), 3));
        g.setAttribute("normal", new BufferAttribute(new Float32Array(this.nor), 3));
        g.setAttribute("uv", new BufferAttribute(new Float32Array(this.uv), 2));
        g.setIndex(this.idx);
        return g;
    }
    /** A closed or open tube / cone along +y from `y0` to `y1`, with radii `r0` and `r1` and `segments` sides. */
    cone(cx: number, y0: number, cz: number, y1: number, r0: number, r1: number, segments: number, jitter = 0, seed = 1): void {
        const rows = 2;
        const base = this.pos.length / 3;
        const slope = (r0 - r1) / Math.max(y1 - y0, 1e-3);
        for (let j = 0; j <= rows; j++) {
            const t = j / rows;
            const y = y0 + (y1 - y0) * t, r = r0 + (r1 - r0) * t;
            for (let i = 0; i <= segments; i++) {
                const a = (i / segments) * Math.PI * 2;
                const w = 1 + jitter * (hash(i % segments, j, seed) - 0.5) * 2;
                const nl = Math.hypot(1, slope);
                this.vertex(cx + Math.cos(a) * r * w, y, cz + Math.sin(a) * r * w, Math.cos(a) / nl, slope / nl, Math.sin(a) / nl, i / segments, t);
            }
        }
        const stride = segments + 1;
        for (let j = 0; j < rows; j++) {
            for (let i = 0; i < segments; i++) {
                const a = base + j * stride + i, b = a + 1, c = a + stride, d = c + 1;
                this.tri(a, b, c);
                this.tri(b, d, c);
            }
        }
    }
    /** A noise displaced ellipsoid (a leaf blob or a rock). */
    blob(cx: number, cy: number, cz: number, rx: number, ry: number, rz: number, seed: number, roughness: number, segments = 10, rings = 7): void {
        const base = this.pos.length / 3;
        const p: number[][] = [];
        for (let j = 0; j <= rings; j++) {
            const v = j / rings, phi = v * Math.PI;
            for (let i = 0; i <= segments; i++) {
                const theta = (i / segments) * Math.PI * 2;
                const wob = 1 + roughness * (hash(i % segments, j, seed) - 0.5) * 2;
                const x = Math.sin(phi) * Math.cos(theta) * wob, y = Math.cos(phi) * wob, z = Math.sin(phi) * Math.sin(theta) * wob;
                p.push([cx + x * rx, cy + y * ry, cz + z * rz]);
                this.vertex(cx + x * rx, cy + y * ry, cz + z * rz, 0, 1, 0, i / segments, v);
            }
        }
        const stride = segments + 1;
        for (let j = 0; j < rings; j++) {
            for (let i = 0; i < segments; i++) {
                const a = base + j * stride + i, b = a + 1, c = a + stride, d = c + 1;
                this.tri(a, c, b);
                this.tri(b, c, d);
            }
        }
        // Normals from the geometry (smooth): accumulate face normals.
        const acc = new Float32Array((this.pos.length / 3 - base) * 3);
        for (let k = this.idx.length - 6 * segments * rings; k < this.idx.length; k += 3) {
            const [ia, ib, ic] = [this.idx[k]! - base, this.idx[k + 1]! - base, this.idx[k + 2]! - base];
            const A = p[ia]!, B = p[ib]!, C = p[ic]!;
            const ux = B[0]! - A[0]!, uy = B[1]! - A[1]!, uz = B[2]! - A[2]!, vx = C[0]! - A[0]!, vy = C[1]! - A[1]!, vz = C[2]! - A[2]!;
            const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
            for (const i of [ia, ib, ic]) { acc[i * 3]! += nx; acc[i * 3 + 1]! += ny; acc[i * 3 + 2]! += nz; }
        }
        for (let i = 0; i < acc.length / 3; i++) {
            const l = Math.hypot(acc[i * 3]!, acc[i * 3 + 1]!, acc[i * 3 + 2]!) || 1;
            // Outward from the center by the face winding; flip if pointing inward.
            let nx = acc[i * 3]! / l, ny = acc[i * 3 + 1]! / l, nz = acc[i * 3 + 2]! / l;
            const q = p[i]!;
            if (nx * (q[0]! - cx) + ny * (q[1]! - cy) + nz * (q[2]! - cz) < 0) { nx = -nx; ny = -ny; nz = -nz; }
            this.nor[(base + i) * 3] = nx; this.nor[(base + i) * 3 + 1] = ny; this.nor[(base + i) * 3 + 2] = nz;
        }
    }
    /** A bent grass blade: a tapered strip of `rows` segments at (x, z) with the given height, width and bend direction. */
    blade(x: number, z: number, height: number, width: number, angle: number, bend: number, rows = 3): void {
        const base = this.pos.length / 3;
        const dx = Math.cos(angle), dz = Math.sin(angle);
        const bx = Math.cos(angle + 1.2), bz = Math.sin(angle + 1.2);
        for (let j = 0; j <= rows; j++) {
            const t = j / rows;
            const w = width * (1 - t * 0.92) * 0.5;
            const off = bend * t * t * height;
            const cx = x + bx * off, cz = z + bz * off, cy = height * t - off * 0.2 * t;
            // Normals lean up so that the blades light like a meadow.
            this.vertex(cx - dx * w, cy, cz - dz * w, -dz * 0.4, 0.9, dx * 0.4, 0, t);
            this.vertex(cx + dx * w, cy, cz + dz * w, -dz * 0.4, 0.9, dx * 0.4, 1, t);
        }
        for (let j = 0; j < rows; j++) {
            const a = base + j * 2, b = a + 1, c = a + 2, d = a + 3;
            this.tri(a, b, c);
            this.tri(b, d, c);
        }
    }
}

function hash(i: number, j: number, seed: number): number {
    let h = Math.imul(i + 1, 374761393) ^ Math.imul(j + 7, 668265263) ^ Math.imul(seed + 3, 2147483647);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
}

// ---- wind ---------------------------------------------------------------------------------------------------------------------------------------

/**
 * A wind field: a steady wind plus travelling gusts. `sample()` returns the horizontal wind vector (m/s) at a position and time.
 *
 * @example
 * const wind = new WindField();
 * wind.speed = 8;
 * const [wx, wz] = wind.sample(x, z, time.elapsed);   // m/s
 */
export class WindField {
    /** Mean wind speed, m/s, and direction (x, z; need not be unit). */
    speed = 5;
    direction: [number, number] = [1, 0.3];
    /** Strength of the gusts relative to the mean (0..1) and their wave length, meters. */
    gustiness = 0.5;
    gustSize = 60;

    sample(x: number, z: number, t: number, out: [number, number] = [0, 0]): [number, number] {
        const l = Math.hypot(this.direction[0], this.direction[1]) || 1;
        const dx = this.direction[0] / l, dz = this.direction[1] / l;
        // Gusts travel with the wind: a sum of sines along the wind direction.
        const along = (x * dx + z * dz) / this.gustSize - (t * this.speed * 0.6) / this.gustSize;
        const across = (-x * dz + z * dx) / (this.gustSize * 1.7);
        const g = 0.5 + 0.5 * Math.sin(along * 6.28 + Math.sin(across * 6.28 + t * 0.4) * 1.3) * Math.sin(along * 2.1 + 1.7 + t * 0.15);
        const s = this.speed * (1 + this.gustiness * (g * 2 - 1));
        out[0] = dx * s;
        out[1] = dz * s;
        return out;
    }
}

// ---- species -------------------------------------------------------------------------------------------------------------------------------------

/** One part of a species: detailed and simplified geometry with a material. */
export interface VegetationPart {
    near: BufferGeometry;
    material: MeshStandardMaterial;
}

/** Placement and drawing rules of one kind of plant. */
export interface VegetationSpecies {
    name: string;
    /** Parts drawn within `lodDistance` (e.g. trunk and foliage). */
    near: VegetationPart[];
    /** One mesh drawn between `lodDistance` and `maxDistance`. */
    far: VegetationPart;
    /** Spacing of the jittered placement grid, meters, and the probability that a grid point gets a plant (before the forest noise). */
    spacing: number;
    probability: number;
    /** Terrain rules: height range (m), lowest allowed normal.y. */
    minHeight: number;
    maxHeight: number;
    minNormalY: number;
    /** Plants form clusters: noise of this scale (m) must exceed `threshold` (0 = everywhere). */
    clusterScale: number;
    clusterThreshold: number;
    /** Random uniform scale range. */
    scale: [number, number];
    /** Distances, meters: near mesh up to `lodDistance`, nothing beyond `maxDistance`. */
    lodDistance: number;
    maxDistance: number;
    /** Meshes cast shadows (near only). */
    castShadow: boolean;
    /** Wind response: lean (shear) per unit height at 10 m/s. */
    windLean: number;
    /** Most instances drawn per mesh. */
    capacity: number;
    /** Distance, meters, within which the instances sway (others stand still). Default 90. */
    windDistance?: number;
    /** Sink into the ground a little (rocks, trunks), meters. */
    sink?: number;
}

function leafTexture(a: [number, number, number], b: [number, number, number]): DataTexture {
    // A vertical gradient (dark at the base, light at the tip) with a bit of noise.
    const w = 8, h = 16;
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const t = y / (h - 1), n = 0.9 + 0.2 * hash(x, y, 4);
            const o = (y * w + x) * 4;
            data[o] = Math.round(Math.min(1, (a[0] + (b[0] - a[0]) * t) * n) * 255);
            data[o + 1] = Math.round(Math.min(1, (a[1] + (b[1] - a[1]) * t) * n) * 255);
            data[o + 2] = Math.round(Math.min(1, (a[2] + (b[2] - a[2]) * t) * n) * 255);
            data[o + 3] = 255;
        }
    }
    const t = new DataTexture(data, w, h);
    t.colorSpace = "srgb";
    t.wrapS = t.wrapT = "clamp";
    return t;
}

/** Ready made species: "conifer", "broadleaf", "grass", "rock", "bush". */
export function createSpecies(kind: "conifer" | "broadleaf" | "grass" | "rock" | "bush", overrides: Partial<VegetationSpecies> = {}): VegetationSpecies {
    const bark = new MeshStandardMaterial({ color: 0x6b4e35, roughness: 0.95 });
    let s: VegetationSpecies;
    if (kind === "conifer") {
        const foliage = new MeshStandardMaterial({ color: 0x4f8f45, roughness: 0.85 });
        foliage.side = DoubleSide;
        const trunk = new MeshBuilder();
        trunk.cone(0, 0, 0, 3.2, 0.28, 0.18, 8);
        const crown = new MeshBuilder();
        for (let i = 0; i < 5; i++) crown.cone(0, 1.6 + i * 1.7, 0, 4.4 + i * 1.7, 2.3 - i * 0.38, 0.12, 11, 0.12, 10 + i);
        const far = new MeshBuilder();
        far.cone(0, 1.2, 0, 10.5, 2.2, 0.15, 7);
        s = {
            name: "conifer", near: [{ near: trunk.build(), material: bark }, { near: crown.build(), material: foliage }], far: { near: far.build(), material: foliage },
            spacing: 6, probability: 0.7, minHeight: 4, maxHeight: 200, minNormalY: 0.82, clusterScale: 260, clusterThreshold: 0.5, scale: [0.8, 1.5],
            lodDistance: 140, maxDistance: 900, castShadow: true, windLean: 0.012, capacity: 20000, sink: 0.1,
        };
    } else if (kind === "broadleaf") {
        const leaves = new MeshStandardMaterial({ color: 0x5f9a3c, roughness: 0.8 });
        const trunk = new MeshBuilder();
        trunk.cone(0, 0, 0, 3.6, 0.32, 0.2, 8);
        const crown = new MeshBuilder();
        const blobs: [number, number, number, number][] = [[0, 5.2, 0, 2.4], [1.4, 4.5, 0.6, 1.7], [-1.3, 4.7, -0.5, 1.8], [0.3, 6.6, -0.4, 1.6], [-0.2, 4.4, 1.4, 1.6]];
        blobs.forEach(([x, y, z, r], i) => crown.blob(x, y, z, r, r * 0.85, r, 20 + i, 0.22));
        const far = new MeshBuilder();
        far.blob(0, 5, 0, 3, 2.6, 3, 40, 0.15, 7, 5);
        far.cone(0, 0, 0, 3.4, 0.3, 0.2, 5);
        s = {
            name: "broadleaf", near: [{ near: trunk.build(), material: bark }, { near: crown.build(), material: leaves }], far: { near: far.build(), material: leaves },
            spacing: 9, probability: 0.55, minHeight: 3, maxHeight: 110, minNormalY: 0.85, clusterScale: 180, clusterThreshold: 0.45, scale: [0.8, 1.4],
            lodDistance: 120, maxDistance: 800, castShadow: true, windLean: 0.01, capacity: 12000, sink: 0.1,
        };
    } else if (kind === "bush") {
        const leaves = new MeshStandardMaterial({ color: 0x4a7a3a, roughness: 0.85 });
        const b = new MeshBuilder();
        for (let i = 0; i < 4; i++) b.blob(Math.cos(i * 1.7) * 0.45, 0.55, Math.sin(i * 1.7) * 0.45, 0.7, 0.55, 0.7, 60 + i, 0.25, 8, 6);
        const far = new MeshBuilder();
        far.blob(0, 0.5, 0, 1, 0.6, 1, 70, 0.1, 6, 4);
        s = {
            name: "bush", near: [{ near: b.build(), material: leaves }], far: { near: far.build(), material: leaves }, spacing: 5, probability: 0.5, minHeight: 2, maxHeight: 150,
            minNormalY: 0.8, clusterScale: 90, clusterThreshold: 0.45, scale: [0.7, 1.6], lodDistance: 100, maxDistance: 400, castShadow: false, windLean: 0.02, capacity: 12000,
        };
    } else if (kind === "grass") {
        const mat = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, map: leafTexture([0.07, 0.14, 0.04], [0.42, 0.55, 0.17]) });
        mat.side = DoubleSide;
        const clump = new MeshBuilder();
        for (let i = 0; i < 9; i++) {
            const a = hash(i, 1, 5) * Math.PI * 2, r = hash(i, 2, 5) * 0.16;
            clump.blade(Math.cos(a) * r, Math.sin(a) * r, 0.35 + hash(i, 3, 5) * 0.3, 0.05 + hash(i, 4, 5) * 0.03, a * 3.1, 0.25 + hash(i, 5, 5) * 0.5);
        }
        const far = new MeshBuilder();
        for (let i = 0; i < 3; i++) far.blade(Math.cos(i * 2.1) * 0.08, Math.sin(i * 2.1) * 0.08, 0.5, 0.14, i * 2.1, 0.3, 1);
        s = {
            name: "grass", near: [{ near: clump.build(), material: mat }], far: { near: far.build(), material: mat }, spacing: 0.8, probability: 0.85, minHeight: 3, maxHeight: 190,
            minNormalY: 0.85, clusterScale: 22, clusterThreshold: 0, scale: [0.8, 1.5], lodDistance: 25, maxDistance: 55, castShadow: false, windLean: 0.35, capacity: 60000,
            windDistance: 55,
        };
    } else {
        const stone = new MeshStandardMaterial({ color: 0x77726a, roughness: 0.9 });
        const b = new MeshBuilder();
        b.blob(0, 0.4, 0, 0.9, 0.55, 0.8, 90, 0.28, 9, 7);
        const far = new MeshBuilder();
        far.blob(0, 0.4, 0, 0.9, 0.55, 0.8, 90, 0.2, 6, 4);
        s = {
            name: "rock", near: [{ near: b.build(), material: stone }], far: { near: far.build(), material: stone }, spacing: 14, probability: 0.4, minHeight: 2, maxHeight: 280,
            minNormalY: 0.5, clusterScale: 120, clusterThreshold: 0.35, scale: [0.6, 3.2], lodDistance: 150, maxDistance: 600, castShadow: true, windLean: 0, capacity: 6000, sink: 0.25,
        };
    }
    return { ...s, ...overrides };
}

// ---- the vegetation system -----------------------------------------------------------------------------------------------------------------

interface SpeciesState {
    species: VegetationSpecies;
    tile: number;
    nearMeshes: InstancedMesh[];
    farMesh: InstancedMesh;
    /** x, y, z, yaw, scale, phase for the near instances (the first `windCount` sway). */
    nearData: Float32Array;
    nearCount: number;
    windCount: number;
    tiles: Map<string, Float32Array>;
    lastCenter: [number, number];
    seed: number;
}

/** Options of {@link Vegetation}. */
export interface VegetationOptions {
    /** The terrain the plants grow on. */
    terrain: Terrain;
    /** The species to scatter; default conifer, broadleaf, bush, grass and rock. */
    species?: VegetationSpecies[];
    /** Wind field; default a new one (connect it to a Weather with `weather.wind = vegetation.wind` or share one). */
    wind?: WindField;
    /** Random seed of the placement. Default 1. */
    seed?: number;
    /** Multiplier of every species' distances (quality setting). Default 1. */
    range?: number;
    /** Water level: nothing grows below this height + a margin. Default 0. */
    seaLevel?: number;
    /** Whether rays (hybrid shadows, reflections, GI) see the plants. Off by default: tens of thousands of instances that change with the camera make a ray tracing structure rebuild every few frames. Plants still cast shadow map shadows. */
    traced?: boolean;
}

/**
 * Plants on a terrain. Add it to the scene and call `update(camera, time)` once per frame.
 *
 * @example
 * const vegetation = new Vegetation({ terrain });
 * scene.add(vegetation);
 * onFrame(() => { terrain.update(camera); vegetation.update(camera, time.elapsed); });
 */
export class Vegetation extends Object3D {
    readonly wind: WindField;
    readonly terrain: Terrain;
    /** Instances drawn after the last update, per species name. */
    readonly counts: Record<string, number> = {};
    /** Tiles generated per frame (when the camera moves into new ground). */
    tilesPerFrame = 24;
    private readonly states: SpeciesState[] = [];
    private readonly range: number;
    private readonly seaLevel: number;
    private readonly traced: boolean;
    private readonly scratch: [number, number] = [0, 0];
    private turn = 0;

    constructor(options: VegetationOptions) {
        super();
        this.type = "Vegetation";
        this.terrain = options.terrain;
        this.wind = options.wind ?? new WindField();
        this.range = options.range ?? 1;
        this.seaLevel = options.seaLevel ?? 0;
        this.traced = options.traced ?? false;
        const seed = options.seed ?? 1;
        const species = options.species ?? [createSpecies("conifer"), createSpecies("broadleaf"), createSpecies("bush"), createSpecies("grass"), createSpecies("rock")];
        species.forEach((sp, i) => this.addSpecies(sp, seed * 100 + i));
    }

    private addSpecies(sp: VegetationSpecies, seed: number): void {
        const nearMeshes = sp.near.map((part) => {
            const m = new InstancedMesh(part.near, part.material, sp.capacity);
            m.count = 0;
            m.castShadow = sp.castShadow;
            m.receiveShadow = true;
            m.traced = this.traced;
            this.add(m);
            return m;
        });
        const farMesh = new InstancedMesh(sp.far.near, sp.far.material, sp.capacity);
        farMesh.count = 0;
        farMesh.castShadow = false;
        farMesh.receiveShadow = true;
        farMesh.traced = this.traced;
        this.add(farMesh);
        const tile = Math.max(16, sp.spacing * 8);
        this.states.push({
            species: sp, tile, nearMeshes, farMesh, nearData: new Float32Array(sp.capacity * 6), nearCount: 0, windCount: 0, tiles: new Map(), lastCenter: [1e9, 1e9], seed,
        });
    }

    private generateTile(st: SpeciesState, tx: number, tz: number): Float32Array {
        const sp = st.species;
        const out: number[] = [];
        const x0 = tx * st.tile, z0 = tz * st.tile;
        const n = Math.max(1, Math.floor(st.tile / sp.spacing));
        const half = this.terrain.height.size / 2 - 8;
        for (let j = 0; j < n; j++) {
            for (let i = 0; i < n; i++) {
                const key = (tx * 73856093) ^ (tz * 19349663) ^ (i * 83492791) ^ (j * 2654435);
                const r0 = hash(key, 1, st.seed), r1 = hash(key, 2, st.seed), r2 = hash(key, 3, st.seed), r3 = hash(key, 4, st.seed), r4 = hash(key, 5, st.seed);
                if (r0 > sp.probability) continue;
                const x = x0 + (i + r1) * sp.spacing, z = z0 + (j + r2) * sp.spacing;
                if (Math.abs(x) > half || Math.abs(z) > half) continue;
                if (sp.clusterThreshold > 0) {
                    const c = clusterNoise(x / sp.clusterScale, z / sp.clusterScale, st.seed);
                    if (c < sp.clusterThreshold) continue;
                    // Denser in the middle of a cluster.
                    if (r4 > 0.25 + (c - sp.clusterThreshold) * 3) continue;
                }
                const y = this.terrain.heightAt(x, z);
                if (y < Math.max(sp.minHeight, this.seaLevel + 1.2) || y > sp.maxHeight) continue;
                if (this.terrain.normalAt(x, z)[1] < sp.minNormalY) continue;
                out.push(x, y - (sp.sink ?? 0), z, r3 * Math.PI * 2, sp.scale[0] + (sp.scale[1] - sp.scale[0]) * r4 * r4 * 0.5 + (sp.scale[1] - sp.scale[0]) * 0.5 * hash(key, 6, st.seed), hash(key, 7, st.seed) * 6.28);
            }
        }
        return new Float32Array(out);
    }

    private writeMatrix(dst: Float32Array, o: number, x: number, y: number, z: number, yaw: number, scale: number, lx: number, lz: number): void {
        const c = Math.cos(yaw) * scale, s = Math.sin(yaw) * scale;
        // Columns: x axis (rotated), y axis (scale up with a shear by the wind lean), z axis, translation.
        dst[o] = c; dst[o + 1] = 0; dst[o + 2] = -s; dst[o + 3] = 0;
        dst[o + 4] = lx * scale; dst[o + 5] = scale; dst[o + 6] = lz * scale; dst[o + 7] = 0;
        dst[o + 8] = s; dst[o + 9] = 0; dst[o + 10] = c; dst[o + 11] = 0;
        dst[o + 12] = x; dst[o + 13] = y; dst[o + 14] = z; dst[o + 15] = 1;
    }

    /** Refills the instance lists of a species around the camera. */
    private rebuild(st: SpeciesState, cx: number, cz: number, time: number): boolean {
        const sp = st.species;
        const maxD = sp.maxDistance * this.range;
        const lod = sp.lodDistance * this.range;
        const r = Math.ceil(maxD / st.tile);
        const ctx = Math.floor(cx / st.tile), ctz = Math.floor(cz / st.tile);
        // Make the missing tiles (nearest first); the rebuild waits until all are there.
        let budget = this.tilesPerFrame;
        let missing = false;
        const need: [number, number, number][] = [];
        for (let dz = -r; dz <= r; dz++) {
            for (let dx = -r; dx <= r; dx++) {
                const tx = ctx + dx, tz = ctz + dz;
                const key = `${tx},${tz}`;
                const dist = Math.hypot((tx + 0.5) * st.tile - cx, (tz + 0.5) * st.tile - cz);
                if (dist > maxD + st.tile) continue;
                if (!st.tiles.has(key)) need.push([tx, tz, dist]);
            }
        }
        need.sort((a, b) => a[2] - b[2]);
        for (const [tx, tz] of need) {
            if (budget-- <= 0) { missing = true; break; }
            st.tiles.set(`${tx},${tz}`, this.generateTile(st, tx, tz));
        }
        const nearList: number[] = [];   // x, y, z, yaw, scale, phase
        const farList: number[] = [];
        const windD = (sp.windDistance ?? 90) * this.range;
        const windList: number[] = [];
        const maxD2 = maxD * maxD, lod2 = lod * lod, wind2 = windD * windD;
        for (let dz = -r; dz <= r; dz++) {
            for (let dx = -r; dx <= r; dx++) {
                const data = st.tiles.get(`${ctx + dx},${ctz + dz}`);
                if (!data) continue;
                for (let k = 0; k < data.length; k += 6) {
                    const ddx = data[k]! - cx, ddz = data[k + 2]! - cz;
                    const d2 = ddx * ddx + ddz * ddz;
                    if (d2 > maxD2) continue;
                    if (d2 <= lod2) {
                        if (d2 <= wind2) windList.push(data[k]!, data[k + 1]!, data[k + 2]!, data[k + 3]!, data[k + 4]!, data[k + 5]!);
                        else nearList.push(data[k]!, data[k + 1]!, data[k + 2]!, data[k + 3]!, data[k + 4]!, data[k + 5]!);
                    } else farList.push(data[k]!, data[k + 1]!, data[k + 2]!, data[k + 3]!, data[k + 4]!, data[k + 5]!);
                }
            }
        }
        // Instances that sway come first in the list.
        const nearCount = Math.min(st.species.capacity, (windList.length + nearList.length) / 6);
        const merged = windList.concat(nearList);
        st.nearData.set(merged.slice(0, nearCount * 6));
        st.nearCount = nearCount;
        st.windCount = Math.min(windList.length / 6, nearCount);
        const farCount = Math.min(sp.capacity, farList.length / 6);
        const dst = st.farMesh.instanceMatrix;
        for (let i = 0; i < farCount; i++) this.writeMatrix(dst, i * 16, farList[i * 6]!, farList[i * 6 + 1]!, farList[i * 6 + 2]!, farList[i * 6 + 3]!, farList[i * 6 + 4]!, 0, 0);
        st.farMesh.count = farCount;
        st.farMesh.allUpdated = true;
        st.farMesh.instanceMatrixNeedsUpdate = true;
        // The near meshes get their matrices written in `sway` (all of them, once, here).
        this.sway(st, time, true);
        this.counts[sp.name] = nearCount + farCount;
        return !missing;
    }

    /** Writes the matrices of the near instances; the swaying ones every frame, the others only when `all` is set. */
    private sway(st: SpeciesState, time: number, all: boolean): void {
        const sp = st.species;
        const lean = sp.windLean;
        const first = st.nearMeshes[0]!;
        const dst = first.instanceMatrix;
        const w = this.scratch;
        const end = all ? st.nearCount : st.windCount;
        const d = st.nearData;
        for (let i = 0; i < end; i++) {
            const k = i * 6;
            let lx = 0, lz = 0;
            if (i < st.windCount && lean > 0) {
                this.wind.sample(d[k]!, d[k + 2]!, time, w);
                // A gentle flutter per plant on top of the field.
                const flutter = 1 + 0.25 * Math.sin(time * 3.1 + d[k + 5]!);
                lx = w[0]! * 0.1 * lean * flutter;
                lz = w[1]! * 0.1 * lean * flutter;
            }
            this.writeMatrix(dst, i * 16, d[k]!, d[k + 1]!, d[k + 2]!, d[k + 3]!, d[k + 4]!, lx, lz);
        }
        for (let m = 1; m < st.nearMeshes.length; m++) st.nearMeshes[m]!.instanceMatrix.set(dst.subarray(0, end * 16));
        for (const m of st.nearMeshes) {
            m.count = st.nearCount;
            if (all) m.allUpdated = true;
            else { m.addUpdateRange(0, end); }
            m.instanceMatrixNeedsUpdate = true;
        }
    }

    /** Places plants around the camera and animates the nearest in the wind. Call once per frame. */
    update(camera: Camera, time: number): void {
        const p = camera.position;
        // At most one species is placed anew per frame (each placement changes the instance count, which makes the renderer pack the layout again).
        let rebuilt = false;
        for (let k = 0; k < this.states.length; k++) {
            const st = this.states[(k + this.turn) % this.states.length]!;
            const moved = Math.hypot(p.x - st.lastCenter[0], p.z - st.lastCenter[1]);
            const threshold = Math.max(st.tile / 3, 6);
            if (!rebuilt && (moved > threshold || st.lastCenter[0] > 1e8)) {
                if (this.rebuild(st, p.x, p.z, time)) st.lastCenter = [p.x, p.z];
                rebuilt = true;
                this.turn = (this.turn + k + 1) % this.states.length;
            } else if (st.windCount > 0 && st.species.windLean > 0) this.sway(st, time, false);
        }
    }

    /** Total instances drawn by the last update. */
    get instanceCount(): number {
        let n = 0;
        for (const k in this.counts) n += this.counts[k]!;
        return n;
    }
}

function clusterNoise(x: number, z: number, seed: number): number {
    // Two octaves of value noise.
    const n = (px: number, pz: number, s: number): number => {
        const ix = Math.floor(px), iz = Math.floor(pz);
        const fx = px - ix, fz = pz - iz;
        const ux = fx * fx * (3 - 2 * fx), uz = fz * fz * (3 - 2 * fz);
        const a = hash(ix, iz, s), b = hash(ix + 1, iz, s), c = hash(ix, iz + 1, s), d = hash(ix + 1, iz + 1, s);
        return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
    };
    return n(x, z, seed) * 0.65 + n(x * 2.3 + 5, z * 2.3 + 9, seed + 1) * 0.35;
}
