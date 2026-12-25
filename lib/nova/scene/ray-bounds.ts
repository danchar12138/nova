import { native } from "nova-native";
import { NovaError } from "../errors";
import type { Ray } from "../math";
import { collectEdits, positionStream, topologyVersion, type BufferAttribute, type BufferGeometry } from "./geometry";

const sortedGroup = 64, flatGroup = 16;
const fanout = 4;
const cache = new WeakMap<BufferGeometry, FaceTree>();

// Quantization affects traversal order only. Bounds and exact hits use the original attributes.
function spatialOrder(g: BufferGeometry, p: BufferAttribute, count: number): Uint32Array {
    const idx = g.index?.array, order = new Uint32Array(count);
    let xyz: Float32Array;
    if (p.array instanceof Float32Array && p.itemSize === 3) xyz = p.array;
    else {
        xyz = new Float32Array(p.count * 3);
        for (let i = 0; i < p.count; i++) {
            xyz[3*i] = p.getX(i); xyz[3*i+1] = p.getY(i); xyz[3*i+2] = p.getZ(i);
        }
    }
    if (idx instanceof Float32Array) {
        for (let i = 0; i < count * 3; i++) {
            if (!Number.isInteger(idx[i]) || idx[i] < 0 || idx[i] >= p.count)
                throw new NovaError("NV-GEOMETRY-0001", `invalid triangle index at corner ${i}`);
        }
    }
    const indices = !idx ? new Uint32Array() : idx instanceof Uint32Array ? idx : Uint32Array.from(idx);
    native.geometryTriangleOrder(idx ? xyz : xyz.subarray(0,count*9), indices.subarray(0,count*3), order);
    return order;
}

// Test projected area of adjacent groups. Retain their original order only if their bounds
// cover little of the mesh. Shuffled faces still use the full centroid permutation.
function contiguousBounds(g: BufferGeometry, p: BufferAttribute, count: number): Float64Array | null {
    if (g.index || !(p.array instanceof Float32Array) || p.itemSize !== 3) return null;
    const n = Math.ceil(count / flatGroup), blocks = new Float64Array(n * 6);
    native.geometryBlockBounds(p.array.subarray(0, count * 9), flatGroup * 3, blocks);
    const {x,y,z} = (g.boundingBox ?? g.computeBoundingBox()).getSize();
    let area = 0;
    for (let i = 0; i < blocks.length; i += 6) {
        const dx = blocks[i+3]-blocks[i], dy = blocks[i+4]-blocks[i+1], dz = blocks[i+5]-blocks[i+2];
        area += dx*(dy+dz) + dy*dz;
    }
    return area <= n * (x*(y+z) + y*z) / 32 ? blocks : null;
}

// Store both directions of the vertex/leaf relation, once per distinct pair. No references to old poses.
class FaceTree {
    private readonly levels: Float64Array[] = [];
    readonly groupSize: number;
    readonly count: number;
    readonly order: Uint32Array | null;
    readonly vertexCount: number;
    readonly vertices: Uint32Array;
    readonly starts: Uint32Array;
    readonly leaves: Uint32Array;
    readonly offsets: Uint32Array;
    private position = -1;
    private revision = -1;
    readonly topology: number;
    private indexRevision: number | undefined;
    private faceLeaves?: Uint32Array;
    private readonly rewired = new Set<number>();

    constructor(g: BufferGeometry, p: BufferAttribute, count: number) {
        this.vertexCount = p.count;
        this.topology = topologyVersion(g);
        this.indexRevision = g.index?.version;
        this.count = count;
        const blocks = contiguousBounds(g, p, count);
        const groupSize = this.groupSize = blocks ? flatGroup : sortedGroup;
        const order = this.order = blocks ? null : spatialOrder(g, p, count), idx = g.index?.array;
        const groups = Math.ceil(count / groupSize);
        for (let n = groups; ; n = Math.ceil(n / fanout)) {
            this.levels.push(!this.levels.length && blocks ? blocks : new Float64Array(n * 6));
            if (n === 1) break;
        }
        if (!order) {
            this.vertices = this.starts = this.offsets = this.leaves = new Uint32Array(0);
            return;
        }
        // A flat triangle owns all three vertices. Its inverse permutation replaces both adjacency lists.
        if (!idx) {
            this.vertices = this.starts = this.offsets = new Uint32Array(0);
            this.leaves = new Uint32Array(count);
            for (let i = 0; i < count; i++) this.leaves[order[i]] = Math.floor(i / groupSize);
            return;
        }
        const starts = this.starts = new Uint32Array(groups + 1), offsets = this.offsets = new Uint32Array(p.count + 1);
        const seen = new Uint32Array(p.count), vertices = new Uint32Array(3 * count);
        let used = 0;
        for (let leaf = 0; leaf < groups; leaf++) {
            const end = Math.min((leaf + 1) * groupSize, count);
            for (let j = leaf * groupSize; j < end; j++) {
                const first = order[j] * 3;
                for (let i = first; i < first + 3; i++) {
                    const v = idx[i];
                    if (seen[v] === leaf + 1) continue;
                    seen[v] = leaf + 1;
                    vertices[used++] = v;
                    offsets[v]++;
                }
            }
            starts[leaf + 1] = used;
        }
        this.vertices = used === vertices.length ? vertices : vertices.slice(0, used);
        const leaves = this.leaves = new Uint32Array(used);
        for (let i = 1; i < offsets.length; i++) offsets[i] += offsets[i - 1];
        for (let leaf = 0; leaf < groups; leaf++) {
            for (let i = starts[leaf]; i < starts[leaf+1]; i++) leaves[--offsets[vertices[i]]] = leaf;
        }
    }

    get bytes(): number {
        return (this.faceLeaves?.byteLength ?? 0) + (this.order?.byteLength ?? 0) + this.starts.byteLength + this.vertices.byteLength + this.offsets.byteLength +
            this.leaves.byteLength + this.levels.reduce((bytes, level) => bytes + level.byteLength, 0);
    }

    // Keep the original face slots. A small set of reconnected leaves reads current indices
    // directly, bypassing both stale directions of the original vertex/leaf relation.
    private changedLeaves(idx: BufferAttribute | null): Set<number> | null {
        if (!idx || !this.order || this.indexRevision === undefined) return null;
        const ranges: { start: number; end: number }[] = [];
        if (!collectEdits(idx, this.indexRevision, ranges)) return null;
        const limit = Math.ceil(this.count / (this.groupSize * 16));
        const changed = new Set<number>();
        for (const { start, end } of ranges) {
            if (end - start > limit * this.groupSize * 3) return null;
            if (!this.faceLeaves) {
                this.faceLeaves = new Uint32Array(this.count);
                for (let i = 0; i < this.count; i++) this.faceLeaves[this.order[i]] = Math.floor(i / this.groupSize);
            }
            for (let i = start; i < Math.min(end, this.count * 3); i++) {
                const v = idx.array[i];
                if (!Number.isInteger(v) || v < 0 || v >= this.vertexCount)
                    throw new NovaError("NV-GEOMETRY-0001", `invalid triangle index at corner ${i}`);
                changed.add(this.faceLeaves[Math.floor(i/3)]);
            }
        }
        for (const leaf of changed) this.rewired.add(leaf);
        return this.rewired.size <= limit ? changed : null;
    }

    refit(p: BufferAttribute, stream: number, index: BufferAttribute | null): number | null {
        const { groupSize, count } = this;
        const same = this.position === stream;
        const positionsChanged = !same || this.revision !== p.version;
        const indicesChanged = this.indexRevision !== index?.version;
        if (!positionsChanged && !indicesChanged) return 0;
        const changed = indicesChanged ? this.changedLeaves(index) : undefined;
        if (changed === null) return null;
        const ranges: { start: number; end: number }[] = [];
        let dirty: Set<number> | undefined;
        if (!positionsChanged) dirty = changed;
        else if (same && collectEdits(p, this.revision, ranges) && ranges.reduce((n, r) => n + r.end - r.start, 0) < p.count / 4) {
            // A newly referenced vertex may be absent from the initial reverse map.
            dirty = new Set(this.rewired);
            for (const r of ranges) {
                if (!this.order) {
                    const end = Math.min(r.end, 3 * count);
                    for (let i = Math.floor(r.start / (groupSize*3)); i * groupSize*3 < end; i++) dirty.add(i);
                    continue;
                }
                const start = this.offsets.length ? this.offsets[r.start] : Math.floor(r.start / 3);
                const end = this.offsets.length ? this.offsets[r.end] : Math.min(this.order.length, Math.ceil(r.end / 3));
                for (let i = start; i < end; i++) dirty.add(this.leaves[i]);
            }
        }
        const packed = !this.order && !dirty && p.itemSize === 3 && p.array instanceof Float32Array;
        // The first set of leaf boxes was already filled while measuring locality.
        if (packed && this.revision !== -1) native.geometryBlockBounds(p.array.subarray(0, count * 9), groupSize * 3, this.levels[0]);
        let updated = packed ? count : 0;
        for (let level = packed ? 1 : 0; level < this.levels.length; level++) {
            const boxes = this.levels[level], children = this.levels[level - 1];
            const parents = dirty ? new Set<number>() : undefined;
            const refresh = (i: number) => {
                if (children) {
                    const o = i * 6, start = o * fanout, end = Math.min(children.length, start + fanout * 6);
                    for (let k = 0; k < 3; k++) {
                        let lo = children[start+k], hi = children[start+k+3];
                        for (let j = start+6; j < end; j+=6) {
                            lo = Math.min(lo,children[j+k]); hi = Math.max(hi,children[j+k+3]);
                        }
                        boxes[o+k] = lo; boxes[o+k+3] = hi;
                    }
                } else {
                    this.refitLeaf(p, i, boxes, index);
                    updated += Math.min(groupSize, count - i * groupSize);
                }
                parents?.add(Math.floor(i / fanout));
            };
            if (dirty) dirty.forEach(refresh);
            else for (let i = 0; i < boxes.length / 6; i++) refresh(i);
            dirty = parents;
        }
        this.position = stream;
        this.revision = p.version;
        this.indexRevision = index?.version;
        return updated;
    }

    private refitLeaf(p: BufferAttribute, leaf: number, box: Float64Array, index: BufferAttribute | null): void {
        const { groupSize, count, order } = this;
        const xyz = p.array, stride = p.itemSize, indexed = this.starts.length > 0 && !this.rewired.has(leaf);
        const start = indexed ? this.starts[leaf] : leaf * groupSize * 3;
        const end = indexed ? this.starts[leaf+1] : Math.min((leaf+1) * groupSize, count) * 3;
        let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
        for (let i = start; i < end; i++) {
            const corner = !indexed && order ? order[Math.floor(i/3)] * 3 + i%3 : i;
            const j = (indexed ? this.vertices[i] : index ? index.array[corner] : corner) * stride;
            const x = xyz[j], y = xyz[j + 1], z = xyz[j + 2];
            x0 = Math.min(x0, x); y0 = Math.min(y0, y); z0 = Math.min(z0, z);
            x1 = Math.max(x1, x); y1 = Math.max(y1, y); z1 = Math.max(z1, z);
        }
        const o = leaf*6;
        box[o] = x0; box[o+1] = y0; box[o+2] = z0;
        box[o+3] = x1; box[o+4] = y1; box[o+5] = z1;
    }

    query(ray: Ray, groups: number[], level = this.levels.length - 1, i = 0): number {
        const box = this.levels[level], b = i*6, {origin:o, direction:d} = ray;
        const pad = 16 * Number.EPSILON * Math.max(1,-box[b],-box[b+1],-box[b+2],box[b+3],box[b+4],box[b+5]);
        let near = 0, far = Infinity;
        for (let k = 0; k < 3; k++) {
            const origin = k === 0 ? o.x : k === 1 ? o.y : o.z, dir = k === 0 ? d.x : k === 1 ? d.y : d.z;
            const lo = box[b+k]-pad, hi = box[b+k+3]+pad;
            if (!dir) {
                if (origin < lo || origin > hi) return 1;
            } else {
                near = Math.max(near, ((dir > 0 ? lo : hi)-origin)/dir);
                far = Math.min(far, ((dir > 0 ? hi : lo)-origin)/dir);
                if (near > far) return 1;
            }
        }
        if (!level) { groups.push(i * this.groupSize); return 1; }
        const end = Math.min(this.levels[level-1].length / 6, (i+1) * fanout);
        let tested = 1;
        for (let j = i * fanout; j < end; j++) tested += this.query(ray, groups, level-1, j);
        return tested;
    }
}

/** @internal Discard the tree shared by all pickers of this geometry. */
export function releaseBounds(g: BufferGeometry): void { cache.delete(g); }

/** @internal Synchronize before traversal. Reports only work performed by this call. */
export function faceTree(g: BufferGeometry, p: BufferAttribute, count: number, stats: { indexBuilds: number; refitTriangles: number }): FaceTree | null {
    if (count < 512) { cache.delete(g); return null; }
    const tree = cache.get(g), stream = positionStream(g);
    if (tree && tree.topology === topologyVersion(g) && tree.count === count && tree.vertexCount === p.count) {
        const updated = tree.refit(p, stream, g.index);
        if (updated !== null) {
            stats.refitTriangles += updated;
            return tree;
        }
    }
    const built = new FaceTree(g, p, count);
    built.refit(p, stream, g.index);
    cache.set(g, built);
    stats.indexBuilds++;
    stats.refitTriangles += count;
    return built;
}
