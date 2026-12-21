// Vegetation (PLAN 12.15, P12): procedural placement of trees, grass and rocks on a Terrain, drawn as GPU instanced meshes with a wind field.
// Placement is a pure function of the tile (deterministic jittered grid + density / slope / height rules), instances are generated per tile on demand
// and cached; the instanced meshes are refilled when the camera has moved a quarter of a tile. Every species has a detailed mesh for the near
// distance and a few triangles for the rest (geometric level of detail; octahedral impostors are not implemented, see ADR 0015). Instances near the
// camera sway with the wind (a shear of the instance matrix, updated every frame for the nearest ones only).
// Ray tracing (hybrid and path tracing modes) sees the plants through ray proxies (ADR 0031): per species a few simplified instanced meshes that hold
// only the nearest `rayBudget` plants within `rayDistance`, refilled together with the raster lists, so reflections, global illumination and the shadows
// of local lights see the foliage while the acceleration structure stays small. The raster meshes themselves stay out of the structures.
import { native } from "nova-native";
import { NovaError } from "../errors";
import type { Color } from "../math";
import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import type { MeshStandardMaterial } from "../scene/material";
import { InstancedMesh } from "../scene/mesh";
import type { WorldMaps } from "./worldmaps";
import { Object3D } from "../scene/object3d";
import type { Camera } from "../scene/camera";
import type { Terrain } from "./terrain";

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
    /** Geometry of this part in the ray tracing structures (the ray proxy). Default: `near` itself when it has at most `rayTriangles` triangles, else a simplified copy (parts with a texture: the species' `far` geometry). */
    ray?: BufferGeometry;
}

/** Placement and drawing rules of one kind of plant. */
export interface VegetationSpecies {
    name: string;
    /** Offline density channel used to thin this species when world maps are supplied. */
    densityLayer?: "canopy" | "subcanopy" | "shrubs" | "herbs" | "groundcover" | "litter";
    /** Parts drawn within `lodDistance` (e.g. trunk and foliage). */
    near: VegetationPart[];
    /** One mesh drawn between `lodDistance` and `maxDistance`. */
    far: VegetationPart;
    /** Spacing of the jittered placement grid, meters, and the probability that a grid point gets a plant (before the forest noise). */
    spacing: number;
    probability: number;
    /** Optional minimum elevation in meters, in addition to the water margin if there is water. */
    minHeight?: number;
    /** Maximum elevation in meters. */
    maxHeight: number;
    /** Lowest allowed vertical component of the surface normal (1 = flat). */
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
    /** Contact tint depth in metres if enabled by the project. Default 0.18. */
    contactDepth?: number;
    /** Distance, meters, within which plants are in the ray tracing structures (through their ray proxies; 0: never). Default `lodDistance`. Past `lodDistance` the proxy is the `far` mesh. */
    rayDistance?: number;
    /** Most plants in the ray tracing structures per part (the nearest ones): the budget of the acceleration structure work, also of the instances rewritten per refill. Default 1024. */
    rayBudget?: number;
    /** Triangles a part may have in the ray tracing structures before it is simplified. Default 1024 (a proxy that differs from the drawn mesh would shadow it with its own surface). */
    rayTriangles?: number;
}

/** What {@link Vegetation} needs of the ground: its size, heights and normals. A {@link Terrain} is one; a flat plane or a height function works as well. */
export interface VegetationGround {
    /** Edge length of the square, meters, centred on the origin; nothing is placed outside it. */
    readonly height: { readonly size: number };
    /** Ground height at (x, z), meters. */
    heightAt(x: number, z: number): number;
    /** Physical water level in meters; omit for dry ground, including ground at y = 0. */
    readonly seaLevel?: number;
    /** Unit surface normal at (x, z). */
    normalAt(x: number, z: number): [number, number, number];
}

/** One plant placed by hand with {@link VegetationOptions.plants}: always there while it is within the species' distance, whatever the placement rules say. */
export interface VegetationPlant {
    /** Name of one of the species of the vegetation (`VegetationSpecies.name`). */
    species: string;
    /** Position on the ground, meters. */
    x: number;
    z: number;
    /** Height of the root, meters. Default: the ground height. */
    y?: number;
    /** Rotation around the vertical axis, radians. Default: from the position. */
    yaw?: number;
    /** Uniform scale. Default: the middle of the species' range. */
    scale?: number;
}

function packedFloats(attribute: BufferAttribute, items: number): Float32Array {
    const out = new Float32Array(attribute.count * items);
    for (let i = 0; i < attribute.count; i++) {
        out[i * items] = attribute.getX(i);
        out[i * items + 1] = attribute.getY(i);
        if (items > 2) out[i * items + 2] = attribute.getZ(i);
    }
    return out;
}

/** A copy of `geometry` with about `maxTriangles` triangles (meshopt; position and normal only: parts with a texture are not simplified). */
function simplified(geometry: BufferGeometry, maxTriangles: number): BufferGeometry {
    const position = geometry.getAttribute("position")!;
    const normal = geometry.getAttribute("normal");
    const index = geometry.index ? Uint32Array.from(geometry.index.array as ArrayLike<number>) : Uint32Array.from({ length: position.count }, (_, i) => i);
    const positions = packedFloats(position, 3), normals = normal ? packedFloats(normal, 3) : new Float32Array(0);
    const part = (name: "positions" | "normals" | "indices") => native.vgSimplifyMesh(positions, normals, index, maxTriangles, name).slice(0);
    const out = new BufferGeometry();
    out.setAttribute("position", new BufferAttribute(new Float32Array(part("positions")), 3));
    out.setIndex(new BufferAttribute(new Uint32Array(part("indices")), 1));
    const n = part("normals");
    if (n.byteLength > 0) out.setAttribute("normal", new BufferAttribute(new Float32Array(n), 3));
    else out.computeVertexNormals();
    return out;
}

function triangleCount(geometry: BufferGeometry): number {
    return (geometry.index ? geometry.index.count : geometry.getAttribute("position")!.count) / 3;
}

/** The geometry a part has in the ray tracing structures (see {@link VegetationPart.ray}). */
function rayGeometry(part: VegetationPart, far: VegetationPart, limit: number): BufferGeometry {
    if (part.ray) return part.ray;
    const tris = triangleCount(part.near);
    if (tris <= limit) return part.near;
    if (part.material.map) return far.near;
    return simplified(part.near, limit);
}

// ---- the vegetation system -----------------------------------------------------------------------------------------------------------------

interface SpeciesState {
    species: VegetationSpecies;
    tile: number;
    nearMeshes: InstancedMesh[];
    farMesh: InstancedMesh;
    /** Ray proxies (one per near part and one for the far mesh); empty when the vegetation is not traced. */
    rayNear: InstancedMesh[];
    raySources: number[];
    swaying: boolean;
    rayFar: InstancedMesh | null;
    /** Plants placed by hand: x, y, z, yaw, scale, phase. */
    pinned: Float32Array;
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
    /** The ground the plants grow on: a {@link Terrain}, or anything with a size, heights and normals (see {@link VegetationGround}). */
    terrain: VegetationGround;
    /** Shared baked environment and species-group density fields; preserves existing placement when omitted. */
    maps?: WorldMaps;
    /** Project-defined geometry, materials and placement rules. An explicit empty array places nothing. */
    species: readonly VegetationSpecies[];
    /** Wind field; default a new one (connect it to a Weather with `weather.wind = vegetation.wind` or share one). */
    wind?: WindField;
    /** Random seed of the placement. Default 1. */
    seed?: number;
    /** Small, deterministic per-plant tint and permanent lean; off by default. */
    variation?: boolean;
    /** Linear receiver tint for root contact styling. Disabled unless explicitly supplied. */
    contactColor?: Color | null;
    /** Multiplier of every species' distances (quality setting). Default 1. */
    range?: number;
    /** Water level in meters: nothing grows within 1.2 m above it or below it. Defaults to `terrain.seaLevel` (omit both for dry ground). */
    seaLevel?: number;
    /**
     * Whether rays (hybrid and path tracing: reflections, global illumination, the shadows of local lights and of the sun) see the plants. On by default:
     * the nearest plants of every species are in the acceleration structure through simplified ray proxies (see `VegetationSpecies.rayDistance`,
     * `rayBudget`, `rayTriangles`), refilled together with the raster lists; wind does not move the proxies. Off: rays pass through the plants, only the
     * shadow maps see them. The drawn meshes are never in the structure themselves (tens of thousands of instances that change with the camera would
     * rebuild it every few frames).
     */
    traced?: boolean;
    /** Plants placed by hand (always there within the species' distances), in addition to the rule based placement. */
    plants?: VegetationPlant[];
}

/**
 * Plants on a terrain. Add it to the scene and call `update(camera, time)` once per frame.
 *
 * @example
 * const vegetation = new Vegetation({ terrain, species });
 * scene.add(vegetation);
 * onFrame(() => { terrain.update(camera); vegetation.update(camera, time.elapsed); });
 */
export class Vegetation extends Object3D {
    readonly wind: WindField;
    readonly terrain: VegetationGround;
    /** Instances drawn after the last update, per species name. */
    readonly counts: Record<string, number> = {};
    /** Tiles generated per frame (when the camera moves into new ground). */
    tilesPerFrame = 24;
    private readonly states: SpeciesState[] = [];
    private readonly range: number;
    private readonly seaLevel: number;
    private readonly traced: boolean;
    private readonly maps: WorldMaps | undefined;
    private readonly variation: boolean;
    private readonly contactColor: Color | null;
    private readonly scratch: [number, number] = [0, 0];
    private turn = 0;

    constructor(options: VegetationOptions) {
        super();
        this.type = "Vegetation";
        this.terrain = options.terrain;
        this.maps = options.maps;
        this.wind = options.wind ?? new WindField();
        this.range = options.range ?? 1;
        this.seaLevel = options.seaLevel ?? options.terrain.seaLevel ?? -Infinity;
        this.traced = options.traced ?? true;
        this.variation = options.variation ?? false;
        this.contactColor = options.contactColor ?? null;
        const seed = options.seed ?? 1;
        const species = options.species;
        if (!Array.isArray(species)) throw new NovaError("NV-ASSET-0001", "Vegetation requires project-defined species (geometry, materials and placement rules)");
        species.forEach((sp, i) => this.addSpecies(sp, seed * 100 + i));
        for (const plant of options.plants ?? []) {
            const st = this.states.find((x) => x.species.name === plant.species);
            if (!st) throw new NovaError("NV-ASSET-0001", `Vegetation: plant of unknown species '${plant.species}' (species: ${this.states.map((x) => x.species.name).join(", ")})`);
            const sp = st.species;
            const y = (plant.y ?? this.terrain.heightAt(plant.x, plant.z)) - (sp.sink ?? 0);
            const grown = new Float32Array(st.pinned.length + 6);
            grown.set(st.pinned);
            grown.set([plant.x, y, plant.z, plant.yaw ?? hash(Math.round(plant.x * 10), Math.round(plant.z * 10), 9) * Math.PI * 2, plant.scale ?? (sp.scale[0] + sp.scale[1]) / 2, hash(Math.round(plant.x * 10), Math.round(plant.z * 10), 10) * 6.28], st.pinned.length);
            st.pinned = grown;
        }
    }

    private addSpecies(sp: VegetationSpecies, seed: number): void {
        const ground = this.contactColor ? { color: this.contactColor, depth: sp.contactDepth ?? 0.18, offset: sp.sink ?? 0 } : null;
        const nearMeshes = sp.near.map((part) => {
            const m = new InstancedMesh(part.near, part.material, sp.capacity);
            m.instanceVariationSeed = this.variation ? seed : null;
            m.groundContact = ground;
            m.count = 0;
            m.castShadow = sp.castShadow;
            m.receiveShadow = true;
            m.traced = false;
            this.add(m);
            return m;
        });
        const farMesh = new InstancedMesh(sp.far.near, sp.far.material, sp.capacity);
        farMesh.instanceVariationSeed = this.variation ? seed : null;
        farMesh.groundContact = ground;
        farMesh.count = 0;
        farMesh.castShadow = false;
        farMesh.receiveShadow = true;
        farMesh.traced = false;
        this.add(farMesh);
        // Ray proxies: simplified copies of the parts, never drawn, in the acceleration structure.
        const rayNear: InstancedMesh[] = [];
        let rayFar: InstancedMesh | null = null;
        const rayDistance = sp.rayDistance ?? sp.lodDistance;
        if (this.traced && rayDistance > 0) {
            const budget = Math.min(sp.capacity, sp.rayBudget ?? 1024), limit = sp.rayTriangles ?? 1024;
            const proxy = (geometry: BufferGeometry, part: VegetationPart, casts: boolean): InstancedMesh => {
                const m = new InstancedMesh(geometry, part.material, budget);
                m.instanceVariationSeed = this.variation ? seed : null;
                m.groundContact = ground;
                m.count = 0;
                m.rayOnly = true;
                m.rayProxy = true;
                m.castShadow = casts;
                m.receiveShadow = false;
                this.add(m);
                return m;
            };
            for (const part of sp.near) rayNear.push(proxy(rayGeometry(part, sp.far, limit), part, sp.castShadow));
            if (rayDistance > sp.lodDistance) rayFar = proxy(sp.far.near, sp.far, false);
        }
        const tile = Math.max(16, sp.spacing * 8);
        this.states.push({
            species: sp, tile, nearMeshes, farMesh, rayNear, rayFar, raySources: [], swaying: false, pinned: new Float32Array(0), nearData: new Float32Array(sp.capacity * 6), nearCount: 0, windCount: 0, tiles: new Map(), lastCenter: [1e9, 1e9], seed,
        });
    }

    private generateTile(st: SpeciesState, tx: number, tz: number): Float32Array {
        const sp = st.species;
        const layer = sp.densityLayer;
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
                if (this.maps && layer) {
                    if (r4 > this.maps.sample(layer, x, z)) continue;
                } else if (sp.clusterThreshold > 0) {
                    const c = clusterNoise(x / sp.clusterScale, z / sp.clusterScale, st.seed);
                    if (c < sp.clusterThreshold) continue;
                    // Denser in the middle of a cluster.
                    if (r4 > 0.25 + (c - sp.clusterThreshold) * 3) continue;
                }
                const y = this.terrain.heightAt(x, z);
                if (y < Math.max(sp.minHeight ?? -Infinity, this.seaLevel + 1.2) || y > sp.maxHeight) continue;
                if (this.terrain.normalAt(x, z)[1] < sp.minNormalY) continue;
                out.push(x, y - (sp.sink ?? 0), z, r3 * Math.PI * 2, sp.scale[0] + (sp.scale[1] - sp.scale[0]) * r4 * r4 * 0.5 + (sp.scale[1] - sp.scale[0]) * 0.5 * hash(key, 6, st.seed), hash(key, 7, st.seed) * 6.28);
            }
        }
        return new Float32Array(out);
    }

    private writeMatrix(dst: Float32Array, o: number, x: number, y: number, z: number, yaw: number, scale: number, phase: number, lx: number, lz: number): void {
        const c = Math.cos(yaw) * scale, s = Math.sin(yaw) * scale;
        if (this.variation) {
            const a = phase * 0.318471, b = phase * 1.33758;
            lx += (a - Math.floor(a) - 0.5) * 0.048;
            lz += (b - Math.floor(b) - 0.5) * 0.048;
        }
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
        const sources: Float32Array[] = [];
        for (let dz = -r; dz <= r; dz++) {
            for (let dx = -r; dx <= r; dx++) {
                const data = st.tiles.get(`${ctx + dx},${ctz + dz}`);
                if (data) sources.push(data);
            }
        }
        if (st.pinned.length > 0) sources.push(st.pinned);
        {
            for (const data of sources) {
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
        for (let i = 0; i < farCount; i++) this.writeMatrix(dst, i * 16, farList[i * 6]!, farList[i * 6 + 1]!, farList[i * 6 + 2]!, farList[i * 6 + 3]!, farList[i * 6 + 4]!, farList[i * 6 + 5]!, 0, 0);
        st.farMesh.count = farCount;
        st.farMesh.allUpdated = true;
        st.farMesh.instanceMatrixNeedsUpdate = true;
        // The near meshes get their matrices written in `sway` (all of them, once, here).
        this.sway(st, time, true);
        this.fillProxies(st, cx, cz, merged, nearCount, farList, farCount);
        this.counts[sp.name] = nearCount + farCount;
        return !missing;
    }

    /**
     * Refills the ray proxies of a species from the lists just made: the nearest `rayBudget` plants within `rayDistance` (the near parts for plants up to
     * `lodDistance`, the far mesh beyond). At most one species is refilled per frame, so a frame writes at most `rayBudget` records per part.
     */
    private fillProxies(st: SpeciesState, cx: number, cz: number, near: number[], nearCount: number, far: number[], farCount: number): void {
        if (st.rayNear.length === 0 && !st.rayFar) return;
        const sp = st.species;
        const budget = st.rayNear[0]?.instanceMatrix.length ? st.rayNear[0]!.instanceMatrix.length / 16 : Math.min(sp.capacity, sp.rayBudget ?? 1024);
        const rayD = (sp.rayDistance ?? sp.lodDistance) * this.range, ray2 = rayD * rayD;
        const pick = (list: number[], count: number, limit2: number): number[] => {
            const keys: number[] = [], idx: number[] = [];
            for (let i = 0; i < count; i++) {
                const dx = list[i * 6]! - cx, dz = list[i * 6 + 2]! - cz, d2 = dx * dx + dz * dz;
                if (d2 <= limit2) { keys.push(d2); idx.push(i); }
            }
            if (idx.length > budget) {
                const order = idx.map((_, j) => j).sort((a, b) => keys[a]! - keys[b]!).slice(0, budget);
                return order.map((j) => idx[j]!);
            }
            return idx;
        };
        const fill = (meshes: InstancedMesh[], list: number[], chosen: number[]): void => {
            if (meshes.length === 0) return;
            const dst = meshes[0]!.instanceMatrix;
            for (let j = 0; j < chosen.length; j++) {
                const k = chosen[j]! * 6;
                this.writeMatrix(dst, j * 16, list[k]!, list[k + 1]!, list[k + 2]!, list[k + 3]!, list[k + 4]!, list[k + 5]!, 0, 0);
            }
            for (let m = 0; m < meshes.length; m++) {
                const mesh = meshes[m]!;
                if (m > 0) mesh.instanceMatrix.set(dst.subarray(0, chosen.length * 16));
                mesh.count = chosen.length;
                mesh.allUpdated = true;
                mesh.instanceMatrixNeedsUpdate = true;
            }
        };
        const lod = sp.lodDistance * this.range;
        const nearChosen = pick(near, nearCount, Math.min(ray2, lod * lod));
        st.raySources = nearChosen;
        for (const proxy of st.rayNear) proxy.count = nearChosen.length;
        this.syncWind(st, true);
        if (st.rayFar) fill([st.rayFar], far, pick(far, farCount, ray2));
        // The ray traced sun sees the near plants through their proxies only when every one of them has one: then the shadow maps do not draw them again.
        const covered = st.rayNear.length > 0 && rayD >= lod && nearChosen.length === nearCount;
        for (const m of st.nearMeshes) m.shadowFromProxy = covered && m.castShadow;
    }

    // Budget sorting can reorder the ray instances. Copy the drawn transform, including wind, by source index.
    private syncWind(st: SpeciesState, all: boolean): void {
        if (!st.rayNear.length) return;
        const src = st.nearMeshes[0]!.instanceMatrix;
        for (const proxy of st.rayNear) {
            let changed = false;
            for (let j = 0; j < st.raySources.length; ++j) {
                const i = st.raySources[j]!;
                if (!all && i >= st.windCount) continue;
                proxy.instanceMatrix.set(src.subarray(i * 16, i * 16 + 16), j * 16);
                if (!all) proxy.addUpdateRange(j);
                changed = true;
            }
            if (all) proxy.allUpdated = true;
            if (changed || all) proxy.instanceMatrixNeedsUpdate = true;
        }
    }

    /** Writes the matrices of the near instances; the swaying ones every frame, the others only when `all` is set. */
    private sway(st: SpeciesState, time: number, all: boolean): void {
        const sp = st.species;
        const lean = sp.windLean;
        st.swaying = lean > 0 && this.wind.speed > 0;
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
            this.writeMatrix(dst, i * 16, d[k]!, d[k + 1]!, d[k + 2]!, d[k + 3]!, d[k + 4]!, d[k + 5]!, lx, lz);
        }
        for (let m = 1; m < st.nearMeshes.length; m++) st.nearMeshes[m]!.instanceMatrix.set(dst.subarray(0, end * 16));
        for (const m of st.nearMeshes) {
            m.count = st.nearCount;
            if (all) m.allUpdated = true;
            else { m.addUpdateRange(0, end); }
            m.instanceMatrixNeedsUpdate = true;
        }
        if (!all) this.syncWind(st, false);
    }

    /**
     * Places all plants around the camera at once (no tile or species budget per frame): for a still scene, a reference render or the first frame of a level.
     * `update` does the same piece by piece.
     *
     * @example
     * vegetation.prewarm(camera);   // the whole forest around the camera exists before the first frame
     */
    prewarm(camera: Camera, time = 0): void {
        const p = camera.position;
        const frame = this.tilesPerFrame;
        this.tilesPerFrame = Number.POSITIVE_INFINITY;
        for (const st of this.states) {
            if (this.rebuild(st, p.x, p.z, time)) st.lastCenter = [p.x, p.z];
        }
        this.tilesPerFrame = frame;
    }

    /** Places plants around the camera and animates the nearest in the wind. Call once per frame. */
    update(camera: Camera, time: number): void {
        const p = camera.position;
        // At most one species is placed anew per frame (each placement changes the instance count, which makes the renderer pack the layout again).
        let rebuilt = false;
        const start = this.turn;
        for (let k = 0; k < this.states.length; k++) {
            const st = this.states[(k + start) % this.states.length]!;
            const moved = Math.hypot(p.x - st.lastCenter[0], p.z - st.lastCenter[1]);
            const threshold = Math.max(st.tile / 3, 6);
            if (!rebuilt && (moved > threshold || st.lastCenter[0] > 1e8)) {
                if (this.rebuild(st, p.x, p.z, time)) st.lastCenter = [p.x, p.z];
                rebuilt = true;
                this.turn = (this.turn + k + 1) % this.states.length;
            } else if (st.windCount > 0 && (st.swaying || (st.species.windLean > 0 && this.wind.speed > 0))) this.sway(st, time, false);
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
