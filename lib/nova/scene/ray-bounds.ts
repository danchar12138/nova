import { Box3, type Ray } from "../math";
import { collectEdits, positionStream, topologyVersion, type BufferAttribute, type BufferGeometry } from "./geometry";

/** @internal Maximum triangles per leaf in the spatial permutation. */
export const groupSize = 64;
const fanout = 4;
const cache = new WeakMap<BufferGeometry, FaceTree>();

// Interleave ten bits per axis. Quantization affects traversal cost only, never the bounds or the hit.
function spread(n: number): number {
    n = Math.min(1023, Math.max(0, n)) | 0;
    n = (n | (n << 16)) & 0x030000ff;
    n = (n | (n << 8)) & 0x0300f00f;
    n = (n | (n << 4)) & 0x030c30c3;
    return (n | (n << 2)) & 0x09249249;
}

function spatialOrder(g: BufferGeometry, p: BufferAttribute, count: number): Uint32Array {
    const xyz = p.array, stride = p.itemSize, idx = g.index?.array;
    const bounds = g.boundingBox ?? g.computeBoundingBox();
    const { min } = bounds, size = bounds.getSize();
    const sx = 1024 / (3 * size.x || 1), sy = 1024 / (3 * size.y || 1), sz = 1024 / (3 * size.z || 1);
    const keys = new Uint32Array(count), offsets = new Uint32Array(1024);
    let order = new Uint32Array(count), tmp = new Uint32Array(count);
    for (let f = 0; f < count; f++) {
        const i = f * 3, a = (idx ? idx[i] : i) * stride, b = (idx ? idx[i+1] : i+1) * stride, c = (idx ? idx[i+2] : i+2) * stride;
        const x = spread((xyz[a] + xyz[b] + xyz[c] - 3 * min.x) * sx);
        const y = spread((xyz[a+1] + xyz[b+1] + xyz[c+1] - 3 * min.y) * sy);
        const z = spread((xyz[a+2] + xyz[b+2] + xyz[c+2] - 3 * min.z) * sz);
        keys[f] = x | (y << 1) | (z << 2);
        order[f] = f;
    }
    for (let shift = 0; shift < 30; shift += 10) {
        offsets.fill(0);
        for (let i = 0; i < count; i++) offsets[(keys[i] >>> shift) & 1023]++;
        let next = 0;
        for (let i = 0; i < offsets.length; i++) { const n = offsets[i]; offsets[i] = next; next += n; }
        for (let i = 0; i < count; i++) {
            const f = order[i];
            tmp[offsets[(keys[f] >>> shift) & 1023]++] = f;
        }
        [order, tmp] = [tmp, order];
    }
    return order;
}

// Store both directions of the vertex/leaf relation, once per distinct pair. No references to old poses.
class FaceTree {
    readonly levels: Box3[][] = [];
    readonly order: Uint32Array;
    readonly vertexCount: number;
    readonly vertices: Uint32Array;
    readonly starts: Uint32Array;
    readonly leaves: Uint32Array;
    readonly offsets: Uint32Array;
    private position = -1;
    private revision = -1;
    readonly topology: number;
    readonly indexRevision: number | undefined;

    constructor(g: BufferGeometry, p: BufferAttribute, count: number) {
        this.vertexCount = p.count;
        this.topology = topologyVersion(g);
        this.indexRevision = g.index?.version;
        const order = this.order = spatialOrder(g, p, count), idx = g.index?.array;
        const groups = Math.ceil(count / groupSize);
        for (let n = groups; ; n = Math.ceil(n / fanout)) {
            this.levels.push(Array.from({ length: n }, () => new Box3()));
            if (n === 1) break;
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
        return this.order.byteLength + this.starts.byteLength + this.vertices.byteLength + this.offsets.byteLength + this.leaves.byteLength;
    }

    refit(p: BufferAttribute, stream: number): number {
        const same = this.position === stream;
        if (same && this.revision === p.version) return 0;
        const ranges: { start: number; end: number }[] = [];
        let dirty: Set<number> | undefined;
        if (same && collectEdits(p, this.revision, ranges) && ranges.reduce((n, r) => n + r.end - r.start, 0) < p.count / 4) {
            dirty = new Set();
            for (const r of ranges) {
                const start = this.offsets.length ? this.offsets[r.start] : Math.floor(r.start / 3);
                const end = this.offsets.length ? this.offsets[r.end] : Math.min(this.order.length, Math.ceil(r.end / 3));
                for (let i = start; i < end; i++) dirty.add(this.leaves[i]);
            }
        }
        let updated = 0;
        for (let level = 0; level < this.levels.length; level++) {
            const boxes = this.levels[level], children = this.levels[level - 1];
            const parents = dirty ? new Set<number>() : undefined;
            const refresh = (i: number) => {
                if (children) {
                    const box = boxes[i].makeEmpty(), end = Math.min(children.length, (i + 1) * fanout);
                    for (let j = i * fanout; j < end; j++) box.union(children[j]);
                } else {
                    this.refitLeaf(p, i, boxes[i]);
                    updated += Math.min(groupSize, this.order.length - i * groupSize);
                }
                parents?.add(Math.floor(i / fanout));
            };
            if (dirty) dirty.forEach(refresh);
            else for (let i = 0; i < boxes.length; i++) refresh(i);
            dirty = parents;
        }
        this.position = stream;
        this.revision = p.version;
        return updated;
    }

    private refitLeaf(p: BufferAttribute, leaf: number, box: Box3): void {
        const xyz = p.array, stride = p.itemSize, indexed = this.starts.length > 0;
        const start = indexed ? this.starts[leaf] : leaf * groupSize * 3;
        const end = indexed ? this.starts[leaf+1] : Math.min((leaf+1) * groupSize, this.order.length) * 3;
        let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
        for (let i = start; i < end; i++) {
            const j = (indexed ? this.vertices[i] : this.order[Math.floor(i/3)] * 3 + i%3) * stride;
            const x = xyz[j], y = xyz[j + 1], z = xyz[j + 2];
            x0 = Math.min(x0, x); y0 = Math.min(y0, y); z0 = Math.min(z0, z);
            x1 = Math.max(x1, x); y1 = Math.max(y1, y); z1 = Math.max(z1, z);
        }
        box.min.set(x0, y0, z0); box.max.set(x1, y1, z1);
        box.expandByScalar(16 * Number.EPSILON * Math.max(1, -x0, -y0, -z0, x1, y1, z1));
    }

    query(ray: Ray, groups: number[], level = this.levels.length - 1, i = 0): number {
        if (this.levels[level][i].intersectRay(ray) === null) return 1;
        if (!level) { groups.push(i * groupSize); return 1; }
        const end = Math.min(this.levels[level-1].length, (i+1) * fanout);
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
    let tree = cache.get(g);
    if (!tree || tree.topology !== topologyVersion(g) || tree.indexRevision !== g.index?.version ||
        tree.order.length !== count || tree.vertexCount !== p.count) {
        tree = new FaceTree(g, p, count);
        cache.set(g, tree);
        stats.indexBuilds++;
    }
    stats.refitTriangles += tree.refit(p, positionStream(g));
    return tree;
}
