import { Color } from "../math";
import type { WorldMaps } from "./worldmaps";
import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import { MeshStandardMaterial } from "../scene/material";
import { Mesh } from "../scene/mesh";
import { Object3D } from "../scene/object3d";
import { DataTexture } from "../scene/texture";
import { VirtualTexture } from "../scene/virtualtexture";
import type { Camera } from "../scene/camera";

/** Project height input: size and coordinates in metres, centred at the origin. */
export type TerrainSource = { maps: WorldMaps } | { size: number; heightAt(x: number, z: number): number };

/** Project albedo callback (sRGB 0..1) and optional project-owned virtual texture. */
export type TerrainOptions = TerrainSource & {
    albedo(x: number, z: number, height: number, normalY: number): [number, number, number];
    virtualTexture?: VirtualTexture;
    /** Return a fresh material for each chunk. The terrain owns the map slot. */
    material?: (level: number) => MeshStandardMaterial;
    /** Water elevation in metres, omitted on dry ground. */
    seaLevel?: number;
};

/** Height and finite difference normals for a project field (metres).
 * @example const slope = new TerrainHeight({ size: 32, heightAt: (x, z) => x - z }).normalAt(0, 0);
 */
export class TerrainHeight {
    readonly size: number;
    readonly heightAt: (x: number, z: number) => number;
    constructor(source: TerrainSource) {
        this.size = "maps" in source ? source.maps.size : source.size;
        this.heightAt = "maps" in source ? (x, z) => source.maps.sample("height", x, z) : source.heightAt.bind(source);
        if (!(this.size > 0 && Number.isFinite(this.size))) throw new RangeError("terrain size must be positive and finite");
    }

    /** Unit surface normal at a position. */
    normalAt(x: number, z: number, step = 0.5): [number, number, number] {
        const dx = this.heightAt(x + step, z) - this.heightAt(x - step, z);
        const dz = this.heightAt(x, z + step) - this.heightAt(x, z - step);
        const nx = -dx / (2 * step), nz = -dz / (2 * step);
        const l = Math.hypot(nx, 1, nz);
        return [nx / l, 1 / l, nz / l];
    }
}

interface Chunk {
    key: string;
    level: number;
    ix: number;
    iz: number;
    mesh: Mesh;
    material: MeshStandardMaterial;
    textured: boolean;
    lastUsed: number;
    /** Albedo rows still to compute when texturing was cut short by the frame budget (see Terrain.texturize). */
    texData?: Uint8Array;
    texRow?: number;
}

const CELLS = 64;
const LEVELS = 7;
const BASE_SIZE = 32;

/**
 * The terrain object. Add it to the scene and call `update(camera)` once per frame (it builds the chunks the camera needs and hides the others).
 *
 * @example
 * const terrain = new Terrain({ size: 256, heightAt, albedo });
 * scene.add(terrain);
 * onFrame(() => { terrain.update(camera); renderer.render(scene, camera); });
 */
export class Terrain extends Object3D {
    readonly height: TerrainHeight;
    /** Water height (m) when supplied. */
    readonly seaLevel?: number;
    /** A chunk is split into 4 finer ones while the camera is closer than `splitFactor` times its size. */
    splitFactor = 1.7;
    /** Chunks that get their albedo texture per frame (the geometry itself is built at once). */
    texturesPerFrame = 4;
    /**
     * Milliseconds per frame spent on albedo textures while only a few chunks wait for one (flying: a new chunk every few dozen frames). A chunk
     * is textured in row slices across frames, so a 128x128 chunk (about 6 ms) never lands in a single frame. With more than `textureBulk` chunks
     * waiting (start, teleport) the budget does not apply to the first chunk of a frame and the others only while it is not used up.
     */
    textureBudgetMs = 1.5;
    /** Number of waiting chunks above which textures are made in whole chunks (fast loading) instead of row slices (even frames). */
    textureBulk = 12;
    /** The albedo texture of a chunk this many texels per side for the finest chunks (coarser chunks use half). */
    textureSize = 128;
    /** Statistics of the last update. */
    readonly stats = { chunks: 0, visible: 0, triangles: 0, built: 0, textured: 0 };
    private readonly chunks = new Map<string, Chunk>();
    private frame = 0;
    /** The GPU virtual texture of the terrain colour (null unless the terrain was made with `virtualTexture: true`): shared by every chunk, its uv are world positions. */
    readonly virtualTexture: VirtualTexture | null = null;
    /** Chunks built per frame while the view changes slowly: a split builds its 4 children over 2 frames and the parent stays visible until they all exist. */
    buildsPerFrame = 2;
    /** Number of missing chunks above which all of them are built in the same frame (loading a view). */
    buildBulk = 24;
    private prebuild: [number, number, number][] = [];
    /** Maximum number of chunks kept (hidden ones are freed least recently used first). */
    maxChunks = 600;
    private maxLevel: number;

    constructor(private readonly options: TerrainOptions) {
        super();
        this.type = "Terrain";
        if (typeof options.albedo !== "function") throw new TypeError("Terrain requires project albedo");
        this.seaLevel = options.seaLevel;
        this.height = new TerrainHeight(options);
        this.virtualTexture = options.virtualTexture ?? null;
        this.maxLevel = Math.max(0, Math.min(LEVELS - 1, Math.ceil(Math.log2(this.height.size / BASE_SIZE)) ));
    }

    /** Height of the terrain at a position (same function the chunks are built from). */
    heightAt(x: number, z: number): number { return this.height.heightAt(x, z); }
    normalAt(x: number, z: number): [number, number, number] { return this.height.normalAt(x, z); }

    /** Approximate linear receiver tint for blending an opaque prop into terrain (coordinates in meters). */
    contactColorAt(x: number, z: number): Color {
        const rgb = this.options.albedo(x, z, this.heightAt(x, z), this.height.normalAt(x, z, 4)[1]);
        const linear = (v: number): number => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        return new Color(linear(rgb[0]), linear(rgb[1]), linear(rgb[2]));
    }

    private chunkBounds(level: number, ix: number, iz: number): [number, number, number, number] {
        const s = BASE_SIZE * 2 ** level;
        return [ix * s, iz * s, (ix + 1) * s, (iz + 1) * s];
    }

    /**
     * Selects the leaves of the quadtree for a camera position. With `builds` >= 0 a chunk is split only while the missing children fit in the
     * remaining count of chunk builds (the others keep showing the parent, which is still in the cache from when it was a leaf).
     */
    private select(cx: number, cy: number, cz: number, out: [number, number, number][], builds = -1): void {
        const half = this.height.size / 2;
        const top = this.maxLevel;
        const rootSize = BASE_SIZE * 2 ** top;
        const rootsPerSide = Math.max(1, Math.ceil(this.height.size / rootSize));
        const first = -Math.floor(rootsPerSide / 2);
        const visit = (level: number, ix: number, iz: number): void => {
            const [x0, z0, x1, z1] = this.chunkBounds(level, ix, iz);
            if (x1 <= -half || x0 >= half || z1 <= -half || z0 >= half) return;
            const s = x1 - x0;
            const dx = Math.max(x0 - cx, 0, cx - x1), dz = Math.max(z0 - cz, 0, cz - z1);
            const mid = this.height.heightAt(Math.min(Math.max((x0 + x1) / 2, -half), half), Math.min(Math.max((z0 + z1) / 2, -half), half));
            const dy = Math.abs(cy - mid) * 0.8;
            const dist = Math.hypot(dx, dz, dy);
            if (level > 0 && dist < s * this.splitFactor) {
                if (builds >= 0 && this.chunks.has(`${level}:${ix}:${iz}`)) {
                    const absent: [number, number, number][] = [];
                    for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) if (!this.chunks.has(`${level - 1}:${ix * 2 + i}:${iz * 2 + j}`)) absent.push([level - 1, ix * 2 + i, iz * 2 + j]);
                    const take = Math.min(builds, absent.length);
                    for (let k = 0; k < take; k++) this.prebuild.push(absent[k]!);
                    builds -= take;
                    if (take < absent.length) { out.push([level, ix, iz]); return; }   // the parent stays until all four children exist
                }
                for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) visit(level - 1, ix * 2 + i, iz * 2 + j);
            } else out.push([level, ix, iz]);
        };
        for (let j = 0; j < rootsPerSide; j++) for (let i = 0; i < rootsPerSide; i++) visit(top, first + i, first + j);
    }

    private build(level: number, ix: number, iz: number): Chunk {
        const [x0, z0, x1, z1] = this.chunkBounds(level, ix, iz);
        const s = x1 - x0;
        const cell = s / CELLS;
        const n = CELLS + 1;
        const hf = (x: number, z: number): number => (this.height.heightAt(x, z));
        const heights = new Float32Array(n * n);
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) heights[j * n + i] = hf(x0 + i * cell, z0 + j * cell);
        // Vertices: the grid plus a skirt ring (4 * n) hanging below the border.
        const skirt = Math.max(cell * 3, 0.8);
        const verts = n * n + 4 * n;
        const pos = new Float32Array(verts * 3), nor = new Float32Array(verts * 3), uv = new Float32Array(verts * 2);
        for (let j = 0; j < n; j++) {
            for (let i = 0; i < n; i++) {
                const v = j * n + i;
                const x = x0 + i * cell, z = z0 + j * cell;
                const h = heights[v]!;
                const hx = (heights[j * n + Math.min(i + 1, n - 1)]! - heights[j * n + Math.max(i - 1, 0)]!) / ((Math.min(i + 1, n - 1) - Math.max(i - 1, 0)) * cell);
                const hz = (heights[Math.min(j + 1, n - 1) * n + i]! - heights[Math.max(j - 1, 0) * n + i]!) / ((Math.min(j + 1, n - 1) - Math.max(j - 1, 0)) * cell);
                const l = Math.hypot(hx, 1, hz);
                pos[v * 3] = x; pos[v * 3 + 1] = h; pos[v * 3 + 2] = z;
                nor[v * 3] = -hx / l; nor[v * 3 + 1] = 1 / l; nor[v * 3 + 2] = -hz / l;
                if (this.virtualTexture) { uv[v * 2] = (x + this.height.size / 2) / this.height.size; uv[v * 2 + 1] = (z + this.height.size / 2) / this.height.size; }
                else { uv[v * 2] = i / CELLS; uv[v * 2 + 1] = j / CELLS; }
            }
        }
        const indices = new Uint32Array(CELLS * CELLS * 6 + 4 * (n - 1) * 6);
        let ni = 0;
        for (let j = 0; j < CELLS; j++) {
            for (let i = 0; i < CELLS; i++) {
                const a = j * n + i, b = a + 1, c = a + n, d = c + 1;
                indices[ni++] = a; indices[ni++] = c; indices[ni++] = b; indices[ni++] = b; indices[ni++] = c; indices[ni++] = d;
            }
        }
        // Skirts: for every border vertex a copy dropped by `skirt` with the same normal and uv.
        const border: number[][] = [[], [], [], []];
        for (let i = 0; i < n; i++) { border[0]!.push(i); border[1]!.push((n - 1) * n + i); border[2]!.push(i * n); border[3]!.push(i * n + n - 1); }
        let next = n * n;
        border.forEach((ring, side) => {
            const base = next;
            for (const v of ring) {
                pos[next * 3] = pos[v * 3]!; pos[next * 3 + 1] = pos[v * 3 + 1]! - skirt; pos[next * 3 + 2] = pos[v * 3 + 2]!;
                nor[next * 3] = nor[v * 3]!; nor[next * 3 + 1] = nor[v * 3 + 1]!; nor[next * 3 + 2] = nor[v * 3 + 2]!;
                uv[next * 2] = uv[v * 2]!; uv[next * 2 + 1] = uv[v * 2 + 1]!;
                next++;
            }
            for (let k = 0; k < ring.length - 1; k++) {
                const a = ring[k]!, b = ring[k + 1]!, c = base + k, d = base + k + 1;
                // Winding so that the skirt faces outward from the chunk (side 0: z min, 1: z max, 2: x min, 3: x max); the skirt is double sided anyway.
                if (side === 0 || side === 3) { indices[ni++] = a; indices[ni++] = b; indices[ni++] = c; indices[ni++] = b; indices[ni++] = d; indices[ni++] = c; }
                else { indices[ni++] = a; indices[ni++] = c; indices[ni++] = b; indices[ni++] = b; indices[ni++] = c; indices[ni++] = d; }
            }
        });
        const geometry = new BufferGeometry();
        geometry.setAttribute("position", new BufferAttribute(pos, 3));
        geometry.setAttribute("normal", new BufferAttribute(nor, 3));
        geometry.setAttribute("uv", new BufferAttribute(uv, 2));
        geometry.setIndex(new BufferAttribute(Uint16Array.from(indices), 1));   // 65 * 65 + 4 * 65 vertices: 16 bit indices
        const material = this.options.material?.(level) ?? new MeshStandardMaterial();
        if (this.virtualTexture) material.map = this.virtualTexture;
        const mesh = new Mesh(geometry, material);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        this.add(mesh);
        const chunk: Chunk = { key: `${level}:${ix}:${iz}`, level, ix, iz, mesh, material, textured: this.virtualTexture !== null, lastUsed: this.frame };
        this.chunks.set(chunk.key, chunk);
        this.stats.built++;
        return chunk;
    }

    private texturize(chunk: Chunk, deadline = 0): boolean {
        const [x0, z0, x1] = this.chunkBounds(chunk.level, chunk.ix, chunk.iz);
        const s = x1 - x0;
        const res = chunk.level === 0 ? this.textureSize : chunk.level <= 2 ? Math.max(32, this.textureSize >> 1) : Math.max(32, this.textureSize >> 2);
        const data = chunk.texData ?? new Uint8Array(res * res * 4);
        const step = Math.min(s / res, 1);
        for (let j = chunk.texRow ?? 0; j < res; j++) {
            if (deadline > 0 && j > (chunk.texRow ?? 0) && performance.now() > deadline) { chunk.texData = data; chunk.texRow = j; return false; }
            for (let i = 0; i < res; i++) {
                const x = x0 + ((i + 0.5) / res) * s, z = z0 + ((j + 0.5) / res) * s;
                const hgt = this.height.heightAt(x, z);
                const nrm = chunk.level <= 3 ? this.height.normalAt(x, z, Math.max(step, 0.5)) : this.height.normalAt(x, z, 4);
                const c = this.options.albedo(x, z, hgt, nrm[1]);
                const o = (j * res + i) * 4;
                data[o] = Math.round(Math.min(1, c[0]) * 255);
                data[o + 1] = Math.round(Math.min(1, c[1]) * 255);
                data[o + 2] = Math.round(Math.min(1, c[2]) * 255);
                data[o + 3] = 255;
            }
        }
        const tex = new DataTexture(data, res, res);
        tex.colorSpace = "srgb";
        tex.wrapS = tex.wrapT = "clamp";
        chunk.material.map = tex;
        chunk.material.needsUpdate = true;
        chunk.textured = true;
        chunk.texData = undefined;
        chunk.texRow = undefined;
        this.stats.textured++;
        return true;
    }

    /** Builds, textures and shows the chunks needed for the camera; hides and eventually frees the rest. Call it every frame. */
    update(camera: Camera): void {
        this.frame++;
        camera.updateWorldMatrix(true, false);
        const p = camera.position;
        let wanted: [number, number, number][] = [];
        this.select(p.x, p.y, p.z, wanted);
        // Flying: a few new chunks per frame are spread over frames (a split costs about 6 ms of building plus the BLASes) while the parents stay
        // visible; loading a view (start, teleport) builds everything at once.
        this.prebuild = [];
        let missing = 0;
        for (const [l, i, j] of wanted) if (!this.chunks.has(`${l}:${i}:${j}`)) missing++;
        if (missing > this.buildsPerFrame && missing <= this.buildBulk) { wanted = []; this.select(p.x, p.y, p.z, wanted, this.buildsPerFrame); }
        this.stats.built = 0;
        this.stats.textured = 0;
        const shown = new Set<string>();
        let triangles = 0;
        for (const [level, ix, iz] of wanted) {
            const key = `${level}:${ix}:${iz}`;
            const chunk = this.chunks.get(key) ?? this.build(level, ix, iz);
            chunk.lastUsed = this.frame;
            shown.add(key);
            triangles += CELLS * CELLS * 2;
        }
        for (const [l, i, j] of this.prebuild) if (!this.chunks.has(`${l}:${i}:${j}`)) this.build(l, i, j);   // children of a split that is spread over frames
        // Textures: nearest chunks first.
        let budget = this.texturesPerFrame;
        const start = performance.now();
        const pending = wanted.filter(([l, i, j]) => !this.chunks.get(`${l}:${i}:${j}`)!.textured).sort((a, b) => a[0] - b[0]);
        const bulk = pending.length > this.textureBulk;
        for (const [l, i, j] of pending) {
            if (budget-- <= 0 || (budget < this.texturesPerFrame - 1 && performance.now() - start > this.textureBudgetMs)) break;
            this.texturize(this.chunks.get(`${l}:${i}:${j}`)!, bulk ? 0 : start + this.textureBudgetMs);
        }
        let visible = 0;
        for (const [key, chunk] of this.chunks) {
            const on = shown.has(key);
            chunk.mesh.visible = on;
            if (on) visible++;
        }
        // Free the least recently used hidden chunks.
        if (this.chunks.size > this.maxChunks) {
            const hidden = [...this.chunks.values()].filter((c) => !shown.has(c.key)).sort((a, b) => a.lastUsed - b.lastUsed);
            for (const c of hidden) {
                if (this.chunks.size <= this.maxChunks) break;
                this.remove(c.mesh);
                c.mesh.geometry.dispose?.();
                this.chunks.delete(c.key);
            }
        }
        this.stats.chunks = this.chunks.size;
        this.stats.visible = visible;
        this.stats.triangles = triangles;
    }

    /** Whether every visible chunk has its texture (after the first frames; for tests and screenshots). */
    get ready(): boolean {
        for (const c of this.chunks.values()) if (c.mesh.visible && !c.textured) return false;
        return this.chunks.size > 0;
    }
}
