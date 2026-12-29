import { native } from "nova-native";
import { SkinBuilder } from "./skin-weights";
// BufferGeometry and BufferAttribute (Three.js names). Attributes: "position" (3), "normal" (3), "uv" (2), "uv1" (2),
// "tangent" (4), "color" (4 or 3). The index is a Uint16Array or Uint32Array.
import { NovaError } from "../errors";
import { Box3, Matrix3, Matrix4, Quaternion, Sphere, Vector3 } from "../math";

let nextGeometryId = 1;
// An attribute may be shared by independently cached geometries. Do not keep owners alive via a shared array.
const owners = new WeakMap<BufferAttribute, Set<WeakRef<BufferGeometry>>>();

// Subtract only edits whose exact stream is known. Manual version bumps and structural edits
// must still invalidate every consumer, including caches that skipped intermediate updates.
const streamEdits = new WeakMap<BufferGeometry, number>();

/** Revision for stream replacement or explicit whole-geometry changes. Combine with each consumed attribute version.
 * @example const revisions = [geometryLayoutVersion(g), g.getAttribute("position")?.version]; */
export function geometryLayoutVersion(g: BufferGeometry): number { return g.version - (streamEdits.get(g) ?? 0); }

// Replacing a vertex stream (including a new pose) preserves face connectivity at equal counts.
const channelReplacements = new WeakMap<BufferGeometry, { total: number; position: number }>();
function channelChanged(g: BufferGeometry, name: string): void {
    let revisions = channelReplacements.get(g);
    if (!revisions) channelReplacements.set(g, revisions = { total: 0, position: 0 });
    revisions.total++;
    if (name === "position") {
        revisions.position++;
        g.boundingBox = g.boundingSphere = null;
    }
    g.version++;
}
/** @internal Includes reinstalling the same position attribute with new contents. */
export function positionStream(g: BufferGeometry): number { return channelReplacements.get(g)?.position ?? 0; }
/** @internal Combine with index.version and vertex count. Manual invalidation still forces a rebuild. */
export function topologyVersion(g: BufferGeometry): number { return geometryLayoutVersion(g) - (channelReplacements.get(g)?.total ?? 0); }

/** The array types a BufferAttribute can hold. */
export type TypedArray = Float32Array | Uint32Array | Uint16Array | Uint8Array | Int32Array;

/** Read one scalar by flat array offset, decoding normalized integer channels as in GPU uploads.
 * @example const u = attributeValue(uv, vertexIndex * uv.itemSize); */
export function attributeValue(attr: BufferAttribute, index: number): number {
    const { array, normalized } = attr;
    if (!normalized || array instanceof Float32Array) return array[index];
    if (array instanceof Int32Array) return Math.max(-1, array[index] / 2147483647);
    return array[index] / (2 ** (8 * array.BYTES_PER_ELEMENT) - 1);
}

// Each consumer reads from its own revision. No consumer clears another's pending edits.
type Edit = { start: number; end: number; step?: number };
// Uniform pages cost one revision. Split only the pages that have partial writes.
// A whole-stream mark supersedes older pages without invalidating GPU buffer identity.
const pageSize = 256;
type Page = number | { newest: number; items: Float64Array };
type History = {
    base: number; version: number; whole: number; pages: Page[];
    // Adjacent consumers can use the publication directly. A zero step means multiple runs.
    start: number; end: number; step: number;
};
const changes = new WeakMap<BufferAttribute, History>();

function stamp(history: History, start: number, end: number, step = 1): void {
    const { pages, version } = history;
    while (start < end) {
        const index = Math.floor(start / pageSize), first = index * pageSize;
        const stop = Math.min(end, first + pageSize);
        if (step === 1 && start === first && stop === first + pageSize) {
            pages[index] = version;
            start = stop;
            continue;
        }
        let page = pages[index] ?? history.whole;
        if (typeof page === "number") pages[index] = page = { newest: version, items: new Float64Array(pageSize).fill(page) };
        page.newest = version;
        if (step === 1 && stop > start + 1) {
            page.items.fill(version, start - first, stop - first);
            start = stop;
        } else {
            for (; start < stop; start += step) page.items[start - first] = version;
        }
    }
}

/** @internal Append complete item ranges since a cache revision, or return false for full refresh. */
export function collectEdits(attribute: BufferAttribute, version: number, out: Edit[], compact = false): boolean {
    if (attribute.version === version) return true;
    const history = changes.get(attribute);
    if (!history || history.version !== attribute.version || version < history.base || version > history.version) return false;
    const count = attribute.count;
    if (version < history.whole) {
        out.push({ start: 0, end: count });
        return true;
    }
    if (version === history.version - 1 && history.step && (compact || history.step === 1)) {
        out.push({ start: history.start, end: history.end, step: history.step === 1 ? undefined : history.step });
        return true;
    }
    // GPU patches can express a regular sequence as one strided dispatch. If the pattern
    // breaks, expand it once and keep using the ordinary sorted contiguous ranges.
    let last: Edit | undefined;
    const append = (start: number, end: number) => {
        if (compact && last) {
            const step = start - last.end + 1;
            if (end === start + 1 && step > 1 && (last.step === step || last.end === last.start + 1)) {
                last.step = step;
                last.end = end;
                return;
            }
            compact = false;
            if (last.step) {
                out.pop();
                const pattern = last;
                for (let j = pattern.start; j < pattern.end; j += pattern.step!) out.push(last = { start: j, end: j + 1 });
            }
        }
        if (last && last.end === start) last.end = end;
        else out.push(last = { start, end });
    };
    const pages = history.pages;
    for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        if (page === undefined || (typeof page === "number" ? page : page.newest) <= version) continue;
        const first = i * pageSize, size = Math.min(count - first, pageSize);
        if (typeof page === "number") append(first, first + size);
        else {
            const items = page.items;
            let j = 0;
            while (j < size) {
                while (j < size && items[j] <= version) j++;
                const start = j;
                while (j < size && items[j] > version) j++;
                if (j > start) append(first + start, first + j);
            }
        }
    }
    return true;
}

function nextRevision(attribute: BufferAttribute): History {
    let history = changes.get(attribute);
    if (!history || history.version !== attribute.version)
        changes.set(attribute, history = { base: attribute.version, version: attribute.version, whole: attribute.version, pages: [], start: 0, end: 0, step: 0 });
    history.version++;
    return history;
}

function invalidate(attribute: BufferAttribute): void {
    attribute.version++;
    const refs = owners.get(attribute);
    if (!refs) return;
    for (const ref of refs) {
        const g = ref.deref();
        if (!g) { refs.delete(ref); continue; }
        if (g.attributes.position === attribute) g.boundingBox = g.boundingSphere = null;
        if (g.index === attribute) g.polygonTriangles = undefined;
        streamEdits.set(g, (streamEdits.get(g) ?? 0) + 1);
        g.version++;
    }
}

/** A typed array interpreted as items of `itemSize` numbers. See {@link BufferAttribute.markUpdated} for known ranges and {@link BufferAttribute.copyChanged} for new data. */
export class BufferAttribute {
    readonly isBufferAttribute = true;
    version = 0;
    constructor(public array: TypedArray, public itemSize: number, public normalized = false) {
        if (!Number.isSafeInteger(itemSize) || itemSize < 1 || array.length % itemSize !== 0) throw new Error(`BufferAttribute: array length ${array.length} is not a multiple of itemSize ${itemSize}`);
    }
    get count(): number { return this.array.length / this.itemSize; }
    /** Mark a complete stream change, including replacing the array or changing its layout.
     * For in-place item ranges use {@link BufferAttribute.markUpdated} instead. */
    set needsUpdate(v: boolean) {
        if (!v) return;
        changes.delete(this);
        invalidate(this);
    }
    /** Publish in-place edits (网格局部更新) to all owners and {@link GpuGeometryCache} consumers, including Renderer.
     * Start and count use zero-based vertex or index items. No needsUpdate or reset required.
     * See {@link GpuGeometryCache.uploadedBytes} or {@link Renderer.graphicsSnapshot} for upload costs.
     * Bounds and index groupings invalidate as for a full edit. Query published ranges with {@link BufferAttribute.changesSince}.
     * step is the positive spacing in items. One call publishes one revision for count items at
     * start + i * step. Gaps stay untouched. E.g. markUpdated(0, 100, 2) marks items 0, 2, …, 198.
     * Each view tracks its own revision. Partially edited pages retain 8 bytes per item in blocks of 256.
     * Full changes or layout changes require a full refresh.
     * NV-GEOMETRY-0001 rejects empty, fractional or out-of-bounds ranges before invalidation.
     * @example
     * positions.array.set(updatedXYZ, firstVertex * 3);
     * positions.markUpdated(firstVertex, updatedXYZ.length / 3);
     */
    markUpdated(start: number, count = 1, step = 1): void {
        const end = start + (count - 1) * step + 1;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || !Number.isSafeInteger(step) ||
            start < 0 || count < 1 || step < 1 || end > this.count)
            throw new NovaError("NV-GEOMETRY-0001", `markUpdated expects an item range inside [0, ${this.count}), got start=${start} count=${count} step=${step}`);
        const history = nextRevision(this);
        history.start = start; history.end = end; history.step = count === 1 ? 1 : step;
        if (start === 0 && step === 1 && end === this.count) {
            history.whole = history.version;
            history.pages = [];
        } else stamp(history, start, end, step);
        invalidate(this);
    }
    /** Published item ranges (顶点变化范围、索引修改范围、增量修改、版本追踪) since a saved version of this same attribute.
     * Sorted and disjoint. [] means no publications. null requires a full refresh (invalid version,
     * missing history or needsUpdate). Check attribute identity and {@link geometryLayoutVersion} separately.
     * Each query is independent. Save the new version after consuming the data. Unmarked CPU writes and direct
     * GPU edits are invisible until published, e.g. by {@link DeformedGeometry.readPose} into a reused target.
     * Reports marked coverage, including short gaps from {@link BufferAttribute.copyChanged}. Strided edits
     * expand to one range per contiguous run. Use the same item units as {@link BufferAttribute.markUpdated}.
     * @example
     * const ranges = positions.changesSince(lastVersion) ?? [{ start: 0, count: positions.count }];
     * for (const { start, count } of ranges) updateSelection(start, count);
     * lastVersion = positions.version;
     */
    changesSince(version: number): { start: number; count: number }[] | null {
        const ranges: Edit[] = [];
        if (!Number.isSafeInteger(version) || version < 0 || !collectEdits(this, version, ranges)) return null;
        return ranges.map(({ start, end }) => ({ start, count: end - start }));
    }
    /** Compare and copy incoming items into this attribute (差异更新、局部上传). Use for a new array
     * whose changed regions are unknown, including GPU readback. For edits already made in place use
     * {@link BufferAttribute.markUpdated}. Requires the same typed array kind, whole items, no overlap.
     * start is the destination item (default 0) or sorted, disjoint destination ranges for compact input
     * from {@link GpuGeometryCache.readVertexChannels}. Sparse input requires independent storage.
     * Comparison uses raw bits, including signed zero. No conversion.
     * Returns the published ranges in destination items, sorted and disjoint. Empty means no version change.
     * Runs may bridge gaps shorter than 16 items. Longer unchanged intervals are never copied.
     * One call publishes one revision. See {@link BufferAttribute.markUpdated} for cache behavior. See {@link GpuGeometryCache.uploadedBytes}.
     * @example
     * const { positions, first } = await renderer.readPosePositions(mesh);
     * const edits = geometry.getAttribute("position")!.copyChanged(positions, first);
     */
    copyChanged(source: TypedArray, start: number | readonly { start: number; count: number }[] = 0): { start: number; count: number }[] {
        const { array, itemSize } = this;
        if (!ArrayBuffer.isView(source) || source.constructor !== array.constructor || source.length % itemSize)
            throw new NovaError("NV-GEOMETRY-0001", `copyChanged needs matching ${array.constructor.name} items of width ${itemSize}`);
        const items = source.length / itemSize;
        const result: { start: number; count: number }[] = [];
        const copy = (data: TypedArray, first: number) => {
            const offset = first * itemSize;
            const bounds = native.geometryCopyChanged(data, array.subarray(offset, offset + data.length), itemSize * array.BYTES_PER_ELEMENT);
            for (let i = 0; i < bounds.length; i += 2) {
                const start = first + bounds[i]!, end = first + bounds[i+1]!;
                result.push({ start, count: end - start });
            }
        };
        if (typeof start === "number") {
            if (!Number.isSafeInteger(start) || start < 0 || start + items > this.count)
                throw new NovaError("NV-GEOMETRY-0001", `copyChanged expects a destination inside [0, ${this.count})`);
            copy(source, start);
        } else {
            if (!Array.isArray(start) || array.buffer === source.buffer)
                throw new NovaError("NV-GEOMETRY-0001", "sparse copyChanged needs destination ranges and separate storage");
            let end = 0, total = 0;
            for (const r of start) {
                if (!r || !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.count) || r.start < end || r.count < 1 || r.start + r.count > this.count)
                    throw new NovaError("NV-GEOMETRY-0001", `copyChanged needs sorted disjoint ranges inside [0, ${this.count})`);
                end = r.start + r.count; total += r.count;
            }
            if (items !== total) throw new NovaError("NV-GEOMETRY-0001", `copyChanged ranges need ${total} items, got ${items}`);
            let offset = 0;
            for (const r of start) {
                const next = offset + r.count * itemSize;
                copy(source.subarray(offset, next), r.start); offset = next;
            }
        }
        if (result.length) {
            const history = nextRevision(this);
            history.step = 0;
            for (const edit of result) stamp(history, edit.start, edit.start + edit.count);
            invalidate(this);
        }
        return result;
    }
    getX(i: number): number { return this.array[i * this.itemSize]; }
    getY(i: number): number { return this.array[i * this.itemSize + 1]; }
    getZ(i: number): number { return this.array[i * this.itemSize + 2]; }
    setXYZ(i: number, x: number, y: number, z: number): this {
        const a = this.array, o = i * this.itemSize;
        a[o] = x; a[o + 1] = y; a[o + 2] = z;
        return this;
    }
    clone(): BufferAttribute { return new BufferAttribute(this.array.slice() as TypedArray, this.itemSize, this.normalized); }
}

/** @internal Vertex channels in the packed GPU layout, in packVertices argument order. */
export const packedChannels = ["position", "normal", "uv", "uv1", "tangent", "color"] as const;
/** @internal Component counts after expansion to float32. */
export const packedWidths = { position: 3, normal: 3, uv: 2, uv1: 2, tangent: 4, color: 4 } satisfies Record<typeof packedChannels[number], number>;

/** @internal Reuse only exact float32 streams. The caller owns the target. */
export function floatChannel(target: BufferGeometry | undefined, name: string, count: number, width: number): BufferAttribute {
    const old = target?.attributes[name];
    return old && !old.normalized && old.itemSize === width && old.array instanceof Float32Array && old.count === count
        ? old : new BufferAttribute(new Float32Array(count * width), width);
}

/** @internal Split the shared 64-byte baked and GPU skin output layout. */
export function unpackVertexAttributes(v: Float32Array, colored: boolean, target?: BufferGeometry): Record<string, BufferAttribute> {
    const n = v.length / 16;
    if (!Number.isInteger(n)) throw new NovaError("NV-GEOMETRY-0001", "expected complete 64-byte vertices");
    const position = floatChannel(target,"position",n,3), normal = floatChannel(target,"normal",n,3);
    const uv = floatChannel(target,"uv",n,2), uv1 = floatChannel(target,"uv1",n,2);
    const tangent = floatChannel(target,"tangent",n,4), color = colored ? floatChannel(target,"color",n,4) : undefined;
    let hasTangent = false;
    const channels = [position, normal, uv, uv1, tangent, color];
    const rgba = color?.array ?? new Uint8Array(0);
    if (target && channels.some((attr,i) => attr && target.attributes[packedChannels[i]!] === attr)) {
        const updates = native.geometryUpdateVertices(v, position.array, normal.array, uv.array, uv1.array, tangent.array, rgba);
        hasTangent = updates[0] !== 0;
        // Workers have joined. Publish one revision per reused field, regardless of tile or run count.
        for (let i = 1; i < updates.length;) {
            const field = updates[i]!, channel = channels[field]!;
            const reused = target.attributes[packedChannels[field]!] === channel;
            const history = reused ? nextRevision(channel) : undefined;
            if (history) history.step = 0;
            do {
                if (history) stamp(history, updates[i+1]!, updates[i+2]!);
                i += 3;
            } while (i < updates.length && updates[i] === field);
            if (history) invalidate(channel);
        }
    } else {
        hasTangent = native.geometryUnpackVertices(v, position.array, normal.array, uv.array, uv1.array, tangent.array, rgba);
    }
    const attributes: Record<string, BufferAttribute> = { position, normal, uv };
    // Unauthored tangent slots in the baked layout are all zero. Keep mixed or malformed data observable.
    if (hasTangent) attributes.tangent = tangent;
    attributes.uv1 = uv1;
    if (color) attributes.color = color;
    return attributes;
}

// Large packed position streams share the same block reduction as triangle picking. A removed
// extreme must shrink the box again. Do a fresh scan on explicit recomputation without published edits.
const blockSize = 512;
const localBounds = new WeakMap<BufferGeometry, { version: number; layout: number; boxes: Float64Array }>();

function updateBlocks(g: BufferGeometry, p: BufferAttribute): Float64Array {
    const layout = geometryLayoutVersion(g), count = Math.ceil(p.count / blockSize);
    const old = localBounds.get(g), ranges: { start: number; end: number }[] = [];
    const boxes = old?.boxes.length === count * 6 ? old.boxes : new Float64Array(count * 6);
    const partial = old && old.layout === layout && old.boxes === boxes && old.version !== p.version &&
        collectEdits(p, old.version, ranges);
    // Do not publish a partially updated cache if malformed input interrupts a reduction.
    localBounds.delete(g);
    if (!partial) native.geometryBlockBounds(p.array, blockSize, boxes);
    else for (let i = 0; i < ranges.length; i++) {
        const first = Math.floor(ranges[i]!.start / blockSize);
        let last = Math.ceil(ranges[i]!.end / blockSize);
        while (i + 1 < ranges.length && ranges[i+1]!.start < (last + 1) * blockSize)
            last = Math.ceil(ranges[++i]!.end / blockSize);
        native.geometryBlockBounds(p.array.subarray(first * blockSize * 3, last * blockSize * 3), blockSize,
            boxes.subarray(first * 6, last * 6));
    }
    localBounds.set(g, { layout, boxes, version: p.version });
    return boxes;
}

function includeBlocks(box: Box3, blocks: Float64Array): void {
    const corner = new Vector3();
    for (let j = 0; j < blocks.length; j += 6) {
        box.min.min(corner.fromArray(blocks, j));
        box.max.max(corner.fromArray(blocks, j+3));
    }
}

// Skip a block only if its farthest corner cannot increase the exact radius.
function extendRadius(p: BufferAttribute, center: Vector3, blocks: Float64Array | null, first: number, end: number, r2: number): number {
    for (let start = first; start < end; start += blockSize) {
        if (blocks) {
            const j = start / blockSize * 6;
            const dx = Math.max(center.x - blocks[j], blocks[j+3] - center.x);
            const dy = Math.max(center.y - blocks[j+1], blocks[j+4] - center.y);
            const dz = Math.max(center.z - blocks[j+2], blocks[j+5] - center.z);
            if (dx * dx + dy * dy + dz * dz <= r2) continue;
        }
        const stop = Math.min(start + blockSize, end);
        for (let i = start; i < stop; i++) {
            const x = p.getX(i) - center.x, y = p.getY(i) - center.y, z = p.getZ(i) - center.z;
            r2 = Math.max(r2, x*x + y*y + z*z);
        }
    }
    return r2;
}

/** @internal Caller verifies stream identity before every resume. No shared writes before completion. */
export function* prepareSphere(g: BufferGeometry, p: BufferAttribute, vertices: number): Generator<"sphere", void> {
    if (p.count <= vertices || p.count < 4096) {
        g.computeBoundingSphere();
        return;
    }
    const batch = Math.ceil(vertices / blockSize) * blockSize;
    const blocks = p.itemSize === 3 && p.array instanceof Float32Array ? new Float64Array(Math.ceil(p.count / blockSize)*6) : null;
    const box = new Box3(), point = new Vector3();
    for (let start = 0; start < p.count; start += batch) {
        const end = Math.min(p.count, start+batch);
        if (blocks) {
            const part = blocks.subarray(start / blockSize * 6, Math.ceil(end / blockSize)*6);
            native.geometryBlockBounds(p.array.subarray(start*3,end*3), blockSize, part);
            includeBlocks(box, part);
        } else {
            for (let i = start; i < end; i++) box.expandByPoint(point.set(p.getX(i),p.getY(i),p.getZ(i)));
        }
        yield "sphere";
    }
    const center = box.getCenter();
    let r2 = 0;
    for (let start = 0; start < p.count; start += batch) {
        r2 = extendRadius(p, center, blocks, start, Math.min(p.count, start+batch), r2);
        yield "sphere";
    }
    if (g.boundingSphere) return;
    if (blocks) localBounds.set(g, { layout: geometryLayoutVersion(g), boxes: blocks, version: p.version });
    else localBounds.delete(g);
    (g.boundingBox ??= new Box3()).copy(box);
    g.boundingSphere = new Sphere().set(center, Math.sqrt(r2));
}

/** Vertex and index data of a mesh. Use {@link EditableMesh.fromGeometry} for topology editing or
 * {@link GpuGeometryCache} for custom shader draws. Sample surfaces with {@link MeshSurfaceSampler}. Publish edits with {@link BufferAttribute.markUpdated} or {@link BufferAttribute.needsUpdate}. */
export class BufferGeometry {
    readonly isBufferGeometry = true;
    readonly id = nextGeometryId++;
    name = "";
    type = "BufferGeometry";
    index: BufferAttribute | null = null;
    /** One positive triangle count per polygon in index order (多边形边界). The counts must cover the index exactly.
     * Adjacent triangles of a polygon share render indices at internal edges. Missing means individual triangles.
     * Set after setIndex(). Replacing indices or expanding to independent triangles clears the grouping.
     * See {@link EditableMesh.fromGeometry} with polygons:true and {@link subdivideGeometry} with scheme:"catmull-clark".
     * @example plane.polygonTriangles = Uint32Array.of(2); // one indexed quad */
    polygonTriangles?: Uint32Array;
    attributes: Record<string, BufferAttribute> = {};
    boundingBox: Box3 | null = null;
    boundingSphere: Sphere | null = null;
    /** Increments on any stream edit. Increment manually to invalidate all uploads, or set {@link BufferAttribute.needsUpdate} on edited streams. */
    version = 0;

    protected influences?: { offsets: Uint32Array; joints: Uint32Array; weights: Float32Array; words: Uint32Array; requiredJoints: number };
    /** Read-only by convention. Vertex i uses [offsets[i], offsets[i+1]) in joints and weights.
     * glTF imports all paired JOINTS_n/WEIGHTS_n in order, omitting zeros and normalizing across sets.
     * Use {@link BufferGeometry.setSkin} to replace the data and invalidate cached poses. */
    get bakedSkin() {
        if (this.influences && this.influences.offsets.length !== this.vertexCount + 1)
            throw new NovaError("NV-GEOMETRY-0001", "vertex count changed, replace the influences with setSkin or explicitly clearSkin before using this geometry");
        return this.influences;
    }

    /** Remove the joint binding (解除蒙皮) before editing as a static mesh. Invalidates cached poses.
     * @example const plain = source.clone().clearSkin(); // rebind the edited mesh with {@link BufferGeometry.setSkin} */
    clearSkin(): this {
        if (this.influences) { this.influences = undefined; this.version++; }
        return this;
    }

    /** Bind skeletal weights (骨骼蒙皮权重), one or more influences per vertex. No fixed joint limit per vertex.
     * Pass this geometry to {@link DeformedGeometry}. {@link subdivideGeometry} blends by joint ID across seams.
     * Inspect {@link BufferGeometry.bakedSkin} or sample a surface with {@link surfaceSkin}. Joint indices address the Skin palette.
     * Copies finite nonnegative float32 weights and normalizes each vertex. Rejects underflow to zero.
     * Remove with {@link BufferGeometry.clearSkin}. Shared CPU and GPU buffers
     * each cost 4 bytes per offset (vertex count + 1) plus 8 per influence within 32-bit GPU byte addressing.
     * @example
     * triangle.setSkin([0, 1, 3, 4], [0, 0, 300, 300], [1, 0.25, 0.75, 1]);
     */
    setSkin(offsets: ArrayLike<number>, joints: ArrayLike<number>, weights: ArrayLike<number>): this {
        const count = joints.length;
        if (!Number.isSafeInteger(count) || count < 0 || offsets.length !== this.vertexCount + 1 || weights.length !== count || offsets.length + 2*count > 0x3fffffff)
            throw new NovaError("NV-GEOMETRY-0001", "setSkin needs vertexCount + 1 offsets, matching joints and weights, and at most 32-bit GPU byte addresses");
        const words = new Uint32Array(offsets.length + 2*count);
        for (let i = 0; i < offsets.length; i++) {
            const offset = offsets[i]!;
            if (!Number.isInteger(offset) || offset < 0 || offset > count) throw new NovaError("NV-GEOMETRY-0001", `invalid skin offset ${i}`);
            words[i] = offset;
        }
        const packed = new Float32Array(words.buffer, (offsets.length + count)*4, count);
        for (let i = 0; i < count; i++) {
            const joint = joints[i]!;
            if (!Number.isInteger(joint) || joint < 0 || joint >= 0xffffffff) throw new NovaError("NV-GEOMETRY-0001", `invalid skin joint ${i}`);
            words[offsets.length + i] = joint;
            const w = weights[i];
            packed[i] = w;
            if (w !== 0 && packed[i] === 0) throw new NovaError("NV-GEOMETRY-0001", `skin weight ${i} underflows float32`);
        }
        return this.bindInfluences(words, true);
    }

    /** @internal Baked blobs and project input share one validated GPU layout. */
    bindInfluences(words: Uint32Array, normalize: boolean): this {
        const start = this.vertexCount + 1, count = (words.length - start)/2;
        if (words[0] !== 0 || words[start-1] !== count || words.byteLength > 0xffffffff)
            throw new NovaError("NV-GEOMETRY-0001", "skin offsets must start at zero and end at the influence count");
        const offsets = words.subarray(0,start), joints = words.subarray(start,start+count);
        const weights = new Float32Array(words.buffer, words.byteOffset + (start+count)*4, count);
        let requiredJoints = 0;
        for (let i = 0; i < this.vertexCount; i++) {
            const begin = offsets[i]!, end = offsets[i+1]!;
            if (end <= begin || end > count) throw new NovaError("NV-GEOMETRY-0001", `invalid skin range at vertex ${i}`);
            let sum = 0;
            for (let k = begin; k < end; k++) {
                const w = weights[k]!;
                if (joints[k] === 0xffffffff) throw new NovaError("NV-GEOMETRY-0001", `invalid skin joint ${k}`);
                if (!(w >= 0 && Number.isFinite(w))) throw new NovaError("NV-GEOMETRY-0001", `invalid skin weight at vertex ${i}`);
                if (w) requiredJoints = Math.max(requiredJoints, joints[k]! + 1);
                sum += w;
            }
            if (!(sum > 0) || (!normalize && Math.abs(sum-1) > 1e-5)) throw new NovaError("NV-GEOMETRY-0001", `invalid total skin weight at vertex ${i}`);
            if (normalize) for (let k = begin; k < end; k++) {
                const w = weights[k];
                weights[k] = w / sum;
                if (w && !weights[k]) throw new NovaError("NV-GEOMETRY-0001", `normalized skin weight ${k} underflows float32`);
            }
        }
        this.influences = { offsets, joints, weights, words, requiredJoints };
        this.version++;
        return this;
    }

    private owner?: WeakRef<BufferGeometry>;
    private track(previous?: BufferAttribute | null, next?: BufferAttribute | null): void {
        if (previous && this.owner && previous !== this.index && !Object.values(this.attributes).includes(previous))
            owners.get(previous)?.delete(this.owner);
        if (!next) return;
        let refs = owners.get(next);
        if (!refs) owners.set(next, refs = new Set());
        refs.add(this.owner ??= new WeakRef(this));
    }
    setAttribute(name: string, attribute: BufferAttribute): this {
        const previous = this.attributes[name];
        this.attributes[name] = attribute;
        this.track(previous, attribute);
        channelChanged(this, name);
        return this;
    }
    getAttribute(name: string): BufferAttribute | undefined { return this.attributes[name]; }
    hasAttribute(name: string): boolean { return name in this.attributes; }
    deleteAttribute(name: string): this {
        const previous = this.attributes[name];
        delete this.attributes[name];
        this.track(previous);
        channelChanged(this, name);
        return this;
    }
    /** @see EditableMesh For topology edits, selected edge bevels and UV seams.
     * @see branchJunction For joining three or more convex section rings into a single surface.
     */
    setIndex(index: BufferAttribute | ArrayLike<number> | null): this {
        const previous = this.index;
        this.polygonTriangles = undefined;
        if (index === null) this.index = null;
        else if (index instanceof BufferAttribute) this.index = index;
        else {
            const wide = Array.prototype.some.call(index, (v: number) => v > 65535);
            this.index = new BufferAttribute(wide ? Uint32Array.from(index) : Uint16Array.from(index), 1);
        }
        this.track(previous, this.index);
        this.version++;
        return this;
    }
    /** Number of vertices. */
    get vertexCount(): number { return this.attributes.position?.count ?? 0; }
    /** Number of indices (or vertices for non-indexed geometry). */
    get indexCount(): number { return this.index ? this.index.count : this.vertexCount; }

    computeBoundingBox(): Box3 {
        const p = this.attributes.position;
        const box = this.boundingBox ?? new Box3();
        if (p && p.itemSize === 3 && p.count >= 4096 && p.array instanceof Float32Array) {
            const out = new Float64Array(6);
            native.geometryBlockBounds(p.array, p.count, out);
            box.min.fromArray(out); box.max.fromArray(out, 3);
        } else if (p && p.itemSize === 3) box.setFromArray(p.array);
        else if (p) {
            const point = new Vector3();
            box.makeEmpty();
            for (let i = 0; i < p.count; i++) box.expandByPoint(point.set(p.getX(i),p.getY(i),p.getZ(i)));
        }
        return this.boundingBox = box;
    }
    /** Bounding-box centre and exact farthest vertex radius in local units. Large float32 XYZ streams
     * cache 48 bytes per 512 vertices. Publish a range with {@link BufferAttribute.markUpdated} to refit it. */
    computeBoundingSphere(): Sphere {
        const p = this.attributes.position;
        const blocks = p && p.itemSize === 3 && p.count >= 4096 && p.array instanceof Float32Array ? updateBlocks(this, p) : null;
        const box = blocks ? (this.boundingBox ??= new Box3()).makeEmpty() : this.computeBoundingBox();
        if (blocks) includeBlocks(box, blocks);
        else localBounds.delete(this);
        const center = box.getCenter();
        const r2 = p ? extendRadius(p, center, blocks, 0, p.count, 0) : 0;
        return (this.boundingSphere ??= new Sphere()).set(center, Math.sqrt(r2));
    }

    /** Area-weighted smooth vertex normals from the triangles (replaces any existing normal attribute). */
    computeVertexNormals(): this {
        const p = this.attributes.position;
        if (!p) return this;
        const normals = new Float32Array(p.count * 3);
        const a = new Vector3(), b = new Vector3(), c = new Vector3(), e1 = new Vector3(), e2 = new Vector3();
        const n = this.indexCount;
        for (let i = 0; i + 2 < n; i += 3) {
            const i0 = this.index ? this.index.array[i] : i, i1 = this.index ? this.index.array[i + 1] : i + 1, i2 = this.index ? this.index.array[i + 2] : i + 2;
            a.set(p.getX(i0), p.getY(i0), p.getZ(i0));
            b.set(p.getX(i1), p.getY(i1), p.getZ(i1));
            c.set(p.getX(i2), p.getY(i2), p.getZ(i2));
            e1.subVectors(c, b);
            e2.subVectors(a, b);
            e1.cross(e2);
            for (const k of [i0, i1, i2]) { normals[k * 3] += e1.x; normals[k * 3 + 1] += e1.y; normals[k * 3 + 2] += e1.z; }
        }
        for (let i = 0; i < p.count; i++) {
            const l = Math.hypot(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]) || 1;
            normals[i * 3] /= l; normals[i * 3 + 1] /= l; normals[i * 3 + 2] /= l;
        }
        return this.setAttribute("normal", new BufferAttribute(normals, 3));
    }

    /** Normal-map tangents (切线, xyz and handedness w). Optional packed double XYZ and UV streams must
     * round to the stored attributes, in the same vertex order. Use them to differentiate before rounding
     * narrow features. {@link EditableMesh.toGeometry} uses its editing precision for generated tangents.
     * Accumulators use 48 temporary bytes per vertex. UVs in the render stream remain unchanged. */
    computeTangents(source?: {positions: Float64Array; uvs: Float64Array}): this {
        const p = this.attributes.position, nrm = this.attributes.normal, uv = this.attributes.uv;
        if (source !== undefined) {
            for (const [raw,attr,width,name] of [[source?.positions,p,3,"positions"],[source?.uvs,uv,2,"uvs"]] as const) {
                if (!(raw instanceof Float64Array) || !attr || attr.itemSize !== width || raw.length !== p.count*width || !nrm)
                    throw new NovaError("NV-GEOMETRY-0001",`computeTangents needs normals and matching Float64Array ${name} (${width} components)`);
                for (let i = 0; i < raw.length; i++) if (!Number.isFinite(raw[i]) || Math.fround(raw[i]) !== attr.array[i])
                    throw new NovaError("NV-GEOMETRY-0001",`computeTangents ${name} mismatch at component ${i}`);
            }
        }
        if (!p || !nrm || !uv) return this;
        const xyz = source?.positions ?? p.array, st = source?.uvs ?? uv.array;
        const tan = new Float64Array(p.count * 3), bit = new Float64Array(p.count * 3), out = new Float32Array(p.count * 4);
        const n = this.indexCount, index = this.index?.array;
        for (let i = 0; i + 2 < n; i += 3) {
            const i0 = index ? index[i] : i, i1 = index ? index[i+1] : i+1, i2 = index ? index[i+2] : i+2;
            const a = i0*p.itemSize, b = i1*p.itemSize, c = i2*p.itemSize;
            const x1 = xyz[b]-xyz[a], y1 = xyz[b+1]-xyz[a+1], z1 = xyz[b+2]-xyz[a+2];
            const x2 = xyz[c]-xyz[a], y2 = xyz[c+1]-xyz[a+1], z2 = xyz[c+2]-xyz[a+2];
            const u = i0*uv.itemSize, v = i1*uv.itemSize, w = i2*uv.itemSize;
            const s1 = st[v]-st[u], t1 = st[v+1]-st[u+1], s2 = st[w]-st[u], t2 = st[w+1]-st[u+1];
            const det = s1*t2 - s2*t1;
            if (det === 0) continue;
            const tx = (t2*x1-t1*x2)/det, ty = (t2*y1-t1*y2)/det, tz = (t2*z1-t1*z2)/det;
            const bx = (s1*x2-s2*x1)/det, by = (s1*y2-s2*y1)/det, bz = (s1*z2-s2*z1)/det;
            for (let k = i; k < i+3; k++) {
                const j = (index ? index[k] : k)*3;
                tan[j] += tx; tan[j+1] += ty; tan[j+2] += tz;
                bit[j] += bx; bit[j+1] += by; bit[j+2] += bz;
            }
        }
        const n3 = new Vector3(), t3 = new Vector3(), b3 = new Vector3();
        for (let i = 0; i < p.count; i++) {
            n3.set(nrm.getX(i), nrm.getY(i), nrm.getZ(i)).normalize();
            t3.set(tan[i * 3], tan[i * 3 + 1], tan[i * 3 + 2]);
            const scale = t3.lengthSq();
            if (!Number.isFinite(scale)) throw new NovaError("NV-GEOMETRY-0001",`non-finite tangent at vertex ${i}`);
            t3.addScaledVector(n3, -n3.dot(t3));
            if (t3.lengthSq() <= 64 * Number.EPSILON**2 * scale) {
                // Collapsed UV or unused pole: project an axis not parallel to the normal.
                if (Math.abs(n3.x) < 0.9) t3.set(1, 0, 0).addScaledVector(n3, -n3.x);
                else t3.set(0, 1, 0).addScaledVector(n3, -n3.y);
            }
            t3.normalize();
            b3.set(bit[i * 3], bit[i * 3 + 1], bit[i * 3 + 2]);
            const w = n3.cross(t3).dot(b3) < 0 ? -1 : 1;
            out[i * 4] = t3.x; out[i * 4 + 1] = t3.y; out[i * 4 + 2] = t3.z; out[i * 4 + 3] = w;
        }
        return this.setAttribute("tangent", new BufferAttribute(out, 4));
    }

    /** Moves the geometry so its bounding box is centered at the origin. */
    center(): this {
        const box = this.computeBoundingBox(), c = box.getCenter();
        return this.translate(-c.x, -c.y, -c.z);
    }
    /**
     * A copy without an index buffer: every triangle gets its own three vertices (all attributes are expanded). Returns this geometry when it has no index.
     *
     * @example
     * const flat = new SphereGeometry(1, 8, 6).toNonIndexed();   // then computeVertexNormals() gives flat shaded facets
     */
    toNonIndexed(): BufferGeometry {
        if (!this.index) return this;
        const index = this.index.array;
        const g = new BufferGeometry();
        for (const [name, a] of Object.entries(this.attributes)) {
            const out = new (a.array.constructor as new (n: number) => TypedArray)(index.length * a.itemSize);
            for (let i = 0; i < index.length; i++) for (let k = 0; k < a.itemSize; k++) out[i * a.itemSize + k] = a.array[index[i]! * a.itemSize + k]!;
            g.setAttribute(name, new BufferAttribute(out, a.itemSize, a.normalized));
        }
        if (this.bakedSkin) {
            const skin = new SkinBuilder();
            for (const i of index) skin.copy(this.bakedSkin,i);
            skin.bind(g);
        }
        g.name = this.name;
        return g;
    }
    /**
     * Offset all vertices in place by metres (调整旋转中心、转轴、枢轴). To put local point p at the origin, translate by -p. Clone shared geometry first.
     *
     * @example
     * new BoxGeometry(1, 1, 1).translate(0, 0.5, 0);   // pivot at the bottom face
     */
    translate(x: number, y: number, z: number): this {
        const p = this.attributes.position;
        for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) + x, p.getY(i) + y, p.getZ(i) + z);
        p.needsUpdate = true;
        return this;
    }
    /**
     * Multiplies the vertex positions by (x, y, z), in place. Normals are corrected for non-uniform scale. Mirroring updates tangent handedness and preserves index order.
     *
     * @example
     * new SphereGeometry(1).scale(2, 1, 1);   // an ellipsoid
     */
    scale(x: number, y: number, z: number): this {
        if (x === y && y === z && x > 0) {
            const p = this.attributes.position;
            for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) * x, p.getY(i) * y, p.getZ(i) * z);
            p.needsUpdate = true;
            return this;
        }
        return this.applyMatrix4(new Matrix4().makeScale(x, y, z));
    }
    /**
     * Transforms the geometry in place: positions as points, normals with the inverse transpose (renormalized), tangent directions as directions.
     * A reflection flips tangent handedness. Reverse triangle winding separately to keep the original facing.
     *
     * @param matrix Any affine matrix.
     * @example
     * geometry.applyMatrix4(new Matrix4().makeRotationY(Math.PI / 2).setPosition(1, 0, 0));
     */
    applyMatrix4(matrix: Matrix4): this {
        const p = this.attributes.position;
        const v = new Vector3();
        if (p) for (let i = 0; i < p.count; i++) { v.set(p.getX(i), p.getY(i), p.getZ(i)).applyMatrix4(matrix); p.setXYZ(i, v.x, v.y, v.z); }
        const n = this.attributes.normal;
        if (n) {
            const e = new Matrix3().getNormalMatrix(matrix).elements;
            for (let i = 0; i < n.count; i++) {
                const x = n.getX(i), y = n.getY(i), z = n.getZ(i);
                const nx = e[0]! * x + e[3]! * y + e[6]! * z, ny = e[1]! * x + e[4]! * y + e[7]! * z, nz = e[2]! * x + e[5]! * y + e[8]! * z;
                const l = Math.hypot(nx, ny, nz) || 1;
                n.setXYZ(i, nx / l, ny / l, nz / l);
            }
        }
        const t = this.attributes.tangent;
        if (t) {
            const e = matrix.elements;
            const mirrored = t.itemSize === 4 && matrix.determinant() < 0;
            for (let i = 0; i < t.count; i++) {
                const x = t.getX(i), y = t.getY(i), z = t.getZ(i);
                const nx = e[0]! * x + e[4]! * y + e[8]! * z, ny = e[1]! * x + e[5]! * y + e[9]! * z, nz = e[2]! * x + e[6]! * y + e[10]! * z;
                const l = Math.hypot(nx, ny, nz) || 1;
                t.setXYZ(i, nx / l, ny / l, nz / l);
                if (mirrored) t.array[4 * i + 3] = -t.array[4 * i + 3]!;
            }
        }
        if (p) p.needsUpdate = true;
        if (n) n.needsUpdate = true;
        if (t) t.needsUpdate = true;
        return this;
    }
    /**
     * Rotates the geometry by a quaternion, in place (positions, normals and tangents).
     *
     * @example
     * geometry.applyQuaternion(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), 0.5));
     */
    applyQuaternion(q: Quaternion): this { return this.applyMatrix4(new Matrix4().makeRotationFromQuaternion(q)); }
    /**
     * Rotates the geometry about the x axis by `angle` radians, in place (positions, normals and tangents).
     *
     * @example
     * new CylinderGeometry(0.5, 0.5, 2).rotateX(Math.PI / 2);   // a cylinder lying along z
     */
    rotateX(angle: number): this { return this.applyMatrix4(new Matrix4().makeRotationX(angle)); }
    /**
     * Rotates the geometry about the y axis by `angle` radians, in place (positions, normals and tangents).
     *
     * @example
     * new PlaneGeometry(2, 2).rotateY(Math.PI);
     */
    rotateY(angle: number): this { return this.applyMatrix4(new Matrix4().makeRotationY(angle)); }
    /**
     * Rotates the geometry about the z axis by `angle` radians, in place (positions, normals and tangents).
     *
     * @example
     * new BoxGeometry(2, 0.2, 0.2).rotateZ(Math.PI / 4);
     */
    rotateZ(angle: number): this { return this.applyMatrix4(new Matrix4().makeRotationZ(angle)); }
    clone(): BufferGeometry {
        const g = new (this.constructor as new () => BufferGeometry)();
        for (const [k, v] of Object.entries(this.attributes)) g.setAttribute(k, v.clone());
        g.setIndex(this.index?.clone() ?? null);
        g.polygonTriangles = this.polygonTriangles?.slice();
        if (this.bakedSkin) g.bindInfluences(this.bakedSkin.words.slice(), false);
        g.name = this.name;
        return g;
    }
    dispose(): void {
        this.version++;
    }
}
