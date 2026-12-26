import { native } from "nova-native";
import { NovaError } from "../errors";
import type { Ray } from "../math";
import { collectEdits, positionStream, prepareSphere, topologyVersion, type BufferAttribute, type BufferGeometry } from "./geometry";

const sortedGroup = 64, flatGroup = 16;
const fanout = 4;
const cache = new WeakMap<BufferGeometry, FaceTree>();

const pending = new WeakMap<BufferGeometry, object>();
type Phase = "sphere" | "blocks" | "pack" | "keys" | "sort" | "links" | "bounds";
type Build<T> = Generator<Phase, T>;

// Keep a single global permutation even for shuffled faces spanning many loading frames.
function* spatialOrder(g: BufferGeometry, p: BufferAttribute, count: number, batch: number): Build<Uint32Array> {
    const idx = g.index?.array, order = new Uint32Array(count);
    let xyz: Float32Array;
    if (p.array instanceof Float32Array && p.itemSize === 3) xyz = p.array;
    else {
        xyz = new Float32Array(p.count * 3);
        for (let start = 0; start < p.count; start += batch * 3) {
            const end = Math.min(start + batch * 3, p.count);
            for (let i = start; i < end; i++) {
                xyz[3*i] = p.getX(i); xyz[3*i+1] = p.getY(i); xyz[3*i+2] = p.getZ(i);
            }
            if (batch < Infinity) yield "pack";
        }
    }
    if (!idx) xyz = xyz.subarray(0, count * 9);
    const indices = idx instanceof Uint32Array ? idx.subarray(0, count*3) : new Uint32Array(idx ? count*3 : 0);
    if (idx && !(idx instanceof Uint32Array)) {
        for (let start = 0; start < count*3; start += batch*3) {
            const end = Math.min(start + batch*3, count*3);
            if (idx instanceof Float32Array) {
                for (let i = start; i < end; i++) {
                    if (!Number.isInteger(idx[i]) || idx[i] < 0 || idx[i] >= p.count)
                        throw new NovaError("NV-GEOMETRY-0001", `invalid triangle index at corner ${i}`);
                }
            }
            indices.set(idx.subarray(start, end), start);
            if (batch < Infinity) yield "pack";
        }
    }
    if (batch === Infinity) {
        native.geometryTriangleOrder(xyz, indices, order);
        return order;
    }
    // Reduce the exact packed stream, independent of project-supplied bounds or trailing vertices.
    const domain = Float32Array.of(Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity), box = new Float64Array(6);
    for (let i = 0; i < xyz.length; i += batch*9) {
        const part = xyz.subarray(i, i+batch*9);
        native.geometryBlockBounds(part, part.length/3, box);
        for (let k = 0; k < 3; k++) {
            domain[k] = Math.min(domain[k], box[k]); domain[k+3] = Math.max(domain[k+3], box[k+3]);
        }
        yield "blocks";
    }
    const keys = new Uint32Array(count), tmp = new Uint32Array(count), bins = new Uint32Array(3072);
    for (let i = 0; i < count; i += batch) {
        const end = Math.min(i+batch, count);
        native.geometryTriangleKeys(idx ? xyz : xyz.subarray(i*9, end*9), indices.subarray(i*3,end*3), domain, keys.subarray(i,end));
        for (let j = i; j < end; j++) {
            const key = keys[j];
            bins[key & 1023]++; bins[1024 + ((key >>> 10) & 1023)]++; bins[2048 + (key >>> 20)]++;
        }
        yield "keys";
    }
    for (let pass = 0; pass < 3; pass++) {
        const src = pass === 1 ? order : tmp, dst = pass === 1 ? tmp : order;
        const shift = 10*pass, offsets = bins.subarray(pass*1024,(pass+1)*1024);
        let next = 0;
        for (let i = 0; i < offsets.length; i++) {
            const size = offsets[i]; offsets[i] = next; next += size;
        }
        for (let i = 0; i < count; i += batch) {
            const end = Math.min(i+batch, count);
            for (let j = i; j < end; j++) {
                const face = pass ? src[j] : j;
                dst[offsets[(keys[face] >>> shift) & 1023]++] = face;
            }
            yield "sort";
        }
    }
    return order;
}

// Keep adjacent groups only if their projected area covers little of the mesh.
function* contiguousBounds(g: BufferGeometry, p: BufferAttribute, count: number, batch: number): Build<Float64Array | null> {
    if (g.index || !(p.array instanceof Float32Array) || p.itemSize !== 3) return null;
    const n = Math.ceil(count / flatGroup), blocks = new Float64Array(n * 6);
    let area = 0;
    for (let start = 0; start < count; start += batch) {
        const end = Math.min(count, start+batch), part = blocks.subarray(start/flatGroup*6, Math.ceil(end/flatGroup)*6);
        native.geometryBlockBounds(p.array.subarray(start*9, end*9), flatGroup * 3, part);
        for (let i = 0; i < part.length; i += 6) {
            const dx = part[i+3]-part[i], dy = part[i+4]-part[i+1], dz = part[i+5]-part[i+2];
            area += dx*(dy+dz) + dy*dz;
        }
        if (batch < Infinity) yield "blocks";
    }
    const {x,y,z} = (g.boundingBox ?? g.computeBoundingBox()).getSize();
    return area <= n * (x*(y+z) + y*z) / 32 ? blocks : null;
}

// Store both directions of the vertex/leaf relation, once per distinct pair. No references to old poses.
class FaceTree {
    private readonly levels: Float64Array[] = [];
    readonly groupSize: number;
    readonly count: number;
    readonly order: Uint32Array | null;
    readonly vertexCount: number;
    private vertices = new Uint32Array(0);
    private starts = this.vertices;
    private leaves = this.vertices;
    private offsets = this.vertices;
    private position = -1;
    private revision = -1;
    readonly topology: number;
    private indexRevision: number | undefined;
    private faceLeaves?: Uint32Array;
    private readonly rewired = new Set<number>();

    private constructor(g: BufferGeometry, p: BufferAttribute, count: number, blocks: Float64Array | null, order: Uint32Array | null) {
        this.vertexCount = p.count;
        this.topology = topologyVersion(g);
        this.indexRevision = g.index?.version;
        this.count = count;
        this.groupSize = blocks ? flatGroup : sortedGroup;
        this.order = order;
        for (let n = Math.ceil(count / this.groupSize); ; n = Math.ceil(n / fanout)) {
            this.levels.push(!this.levels.length && blocks ? blocks : new Float64Array(n * 6));
            if (n === 1) break;
        }
    }

    static *build(g: BufferGeometry, p: BufferAttribute, count: number, batch: number): Build<FaceTree> {
        const blocks = yield* contiguousBounds(g, p, count, batch);
        const order = blocks ? null : yield* spatialOrder(g, p, count, batch);
        const tree = new FaceTree(g, p, count, blocks, order);
        if (order) yield* tree.connect(order, g.index?.array, batch);
        for (let level = blocks ? 1 : 0; level < tree.levels.length; level++) {
            const groups = tree.levels[level].length / 6, step = batch / tree.groupSize;
            for (let first = 0; first < groups; first += step) {
                const end = Math.min(groups, first+step);
                for (let i = first; i < end; i++) tree.refresh(p, g.index, level, i);
                if (batch < Infinity && (end < groups || (!level && groups > step))) yield "bounds";
            }
        }
        tree.position = positionStream(g);
        tree.revision = p.version;
        return tree;
    }

    private *connect(order: Uint32Array, idx: BufferAttribute["array"] | undefined, batch: number): Build<void> {
        const {count,groupSize,vertexCount} = this, groups = Math.ceil(count / groupSize);
        if (!idx) {
            this.leaves = new Uint32Array(count);
            for (let start = 0; start < count; start += batch) {
                const end = Math.min(count,start+batch);
                for (let i = start; i < end; i++) this.leaves[order[i]] = Math.floor(i / groupSize);
                if (batch < Infinity) yield "links";
            }
            return;
        }
        const starts = this.starts = new Uint32Array(groups + 1), offsets = this.offsets = new Uint32Array(vertexCount + 1);
        const seen = new Uint32Array(vertexCount), vertices = new Uint32Array(3 * count);
        let used = 0;
        const step = batch / groupSize;
        for (let first = 0; first < groups; first += step) {
            const last = Math.min(groups, first+step);
            for (let leaf = first; leaf < last; leaf++) {
                const end = Math.min((leaf + 1) * groupSize, count);
                for (let j = leaf * groupSize; j < end; j++) {
                    const start = order[j] * 3;
                    for (let i = start; i < start + 3; i++) {
                        const v = idx[i];
                        if (seen[v] === leaf + 1) continue;
                        seen[v] = leaf + 1;
                        vertices[used++] = v;
                        offsets[v]++;
                    }
                }
                starts[leaf + 1] = used;
            }
            if (batch < Infinity) yield "links";
        }
        this.vertices = used === vertices.length ? vertices : new Uint32Array(used);
        const leaves = this.leaves = new Uint32Array(used);
        for (let first = 1; first < offsets.length; first += batch*3) {
            const end = Math.min(offsets.length,first+batch*3);
            for (let i = first; i < end; i++) offsets[i] += offsets[i - 1];
            if (batch < Infinity) yield "links";
        }
        for (let first = 0; first < groups; first += step) {
            const last = Math.min(groups, first+step);
            if (this.vertices !== vertices) this.vertices.set(vertices.subarray(starts[first],starts[last]),starts[first]);
            for (let leaf = first; leaf < last; leaf++) {
                for (let i = starts[leaf]; i < starts[leaf+1]; i++) leaves[--offsets[vertices[i]]] = leaf;
            }
            if (batch < Infinity) yield "links";
        }
    }

    current(g: BufferGeometry, p: BufferAttribute, count: number): boolean {
        return this.count === count && this.vertexCount === p.count && this.topology === topologyVersion(g) &&
            this.position === positionStream(g) && this.revision === p.version && this.indexRevision === g.index?.version;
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
        if (packed) native.geometryBlockBounds(p.array.subarray(0, count * 9), groupSize * 3, this.levels[0]);
        let updated = packed ? count : 0;
        for (let level = packed ? 1 : 0; level < this.levels.length; level++) {
            const boxes = this.levels[level];
            const parents = dirty ? new Set<number>() : undefined;
            const refresh = (i: number) => {
                this.refresh(p, index, level, i);
                if (!level) updated += Math.min(groupSize, count - i * groupSize);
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

    private refresh(p: BufferAttribute, index: BufferAttribute | null, level: number, i: number): void {
        const boxes = this.levels[level], children = this.levels[level - 1];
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
        }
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
export function releaseBounds(g: BufferGeometry): void { cache.delete(g); pending.delete(g); }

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
    const result = FaceTree.build(g, p, count, Infinity).next();
    if (!result.done) throw new Error("unexpected pause in synchronous build");
    const built = result.value;
    pending.delete(g);
    cache.set(g, built);
    stats.indexBuilds++;
    stats.refitTriangles += count;
    return built;
}

/** @internal A release or competing build revokes the token. Only publish a complete, current tree. */
export function* prepareTree(geometry: BufferGeometry, triangles: number): Generator<{
    geometry: BufferGeometry; bytes: number; phase: Phase | "ready" | "invalidated";
}, void> {
    const p = geometry.getAttribute("position"), count = Math.floor(geometry.indexCount / 3);
    const batch = Math.ceil(triangles / sortedGroup) * sortedGroup;
    const existing = cache.get(geometry);
    if (!p || Math.max(count, p.count/3) <= batch || (geometry.boundingSphere && existing?.current(geometry,p,count))) {
        yield {geometry, bytes: prepareBounds(geometry), phase: "ready"};
        return;
    }
    const token = {}, topology = topologyVersion(geometry), stream = positionStream(geometry);
    const revision = p.version, index = geometry.index?.version;
    const stale = () => pending.get(geometry) !== token || topology !== topologyVersion(geometry) ||
        stream !== positionStream(geometry) || revision !== p.version || index !== geometry.index?.version;
    const progress = (phase: Phase | "invalidated") => ({geometry, phase, bytes: 0});
    pending.set(geometry, token);
    try {
        if (!geometry.boundingSphere) {
            for (const phase of prepareSphere(geometry,p,batch*3)) {
                yield progress(phase);
                if (stale()) { yield progress("invalidated"); return; }
            }
        }
        if (count < 512 || existing?.current(geometry,p,count)) {
            yield {geometry, bytes: prepareBounds(geometry), phase: "ready"};
            return;
        }
        const work = FaceTree.build(geometry,p,count,batch);
        for (;;) {
            const result = work.next();
            if (result.done) {
                cache.set(geometry,result.value);
                pending.delete(geometry);
                yield {geometry, bytes: result.value.bytes, phase: "ready"};
                return;
            }
            yield progress(result.value);
            if (stale() || existing?.current(geometry,p,count)) { yield progress("invalidated"); return; }
        }
    } finally {
        if (pending.get(geometry) === token) pending.delete(geometry);
    }
}

/** @internal Synchronous single-geometry preparation. */
export function prepareBounds(geometry: BufferGeometry): number {
    const p = geometry.getAttribute("position");
    if (!p) { releaseBounds(geometry); return 0; }
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const tree = faceTree(geometry, p, Math.floor(geometry.indexCount / 3), { indexBuilds: 0, refitTriangles: 0 });
    return tree?.bytes ?? 0;
}
