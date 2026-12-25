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
const changes = new WeakMap<BufferAttribute, { start: number; end: number }[]>();
const historyLength = 32;

/** @internal Append complete item ranges since a cache revision, or return false for full refresh. */
export function collectEdits(attribute: BufferAttribute, version: number, out: { start: number; end: number }[]): boolean {
    const count = attribute.version - version;
    if (!count) return true;
    const history = changes.get(attribute);
    if (!history || count < 0 || count > history.length) return false;
    for (let i = history.length - count; i < history.length; i++) out.push(history[i]!);
    return true;
}

/** A typed array interpreted as items of `itemSize` numbers. See {@link BufferAttribute.markUpdated} for local edits. */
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
        this.invalidate();
    }
    /** Publish in-place edits to all owners and {@link GpuGeometryCache} consumers, including Renderer.
     * Start and count use zero-based vertex or index items. No needsUpdate or reset required.
     * See {@link GpuGeometryCache.uploadedBytes} or {@link Renderer.graphicsSnapshot} for upload costs.
     * Bounds and index groupings invalidate as for a full edit. Each cache merges overlapping ranges.
     * After more than 32 missed edits, a full change or a layout change the affected buffer refreshes in full.
     * NV-GEOMETRY-0001 rejects empty, fractional or out-of-bounds ranges before invalidation.
     * @example
     * positions.array.set(updatedXYZ, firstVertex * 3);
     * positions.markUpdated(firstVertex, updatedXYZ.length / 3);
     */
    markUpdated(start: number, count = 1): void {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 || count < 1 || start + count > this.count)
            throw new NovaError("NV-GEOMETRY-0001", `markUpdated expects an item range inside [0, ${this.count}), got start=${start} count=${count}`);
        let history = changes.get(this);
        if (!history) changes.set(this, history = []);
        if (history.length === historyLength) history.shift();
        history.push({ start, end: start + count });
        this.invalidate();
    }
    private invalidate(): void {
        this.version++;
        const refs = owners.get(this);
        if (!refs) return;
        for (const ref of refs) {
            const g = ref.deref();
            if (!g) { refs.delete(ref); continue; }
            if (g.attributes.position === this) g.boundingBox = g.boundingSphere = null;
            if (g.index === this) g.polygonTriangles = undefined;
            streamEdits.set(g, (streamEdits.get(g) ?? 0) + 1);
            g.version++;
        }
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

// The cooker validates COLOR_0 as finite linear components in [0, 1].
function colorHalf(word: number): number {
    const exponent = (word >>> 10) & 31;
    return ((word & 1023) + (exponent ? 1024 : 0)) * 2 ** (Math.max(1, exponent) - 25);
}

/** @internal Split the shared 64-byte baked and GPU skin output layout. */
export function unpackVertexAttributes(v: Float32Array, colored: boolean): Record<string, BufferAttribute> {
    const n = v.length / 16;
    const attributes: Record<string, BufferAttribute> = {};
    const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3), uv = new Float32Array(n * 2), tan = new Float32Array(n * 4), uv1 = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
        const o = i * 16;
        pos.set(v.subarray(o, o + 3), i * 3);
        nrm.set(v.subarray(o + 3, o + 6), i * 3);
        uv.set(v.subarray(o + 6, o + 8), i * 2);
        tan.set(v.subarray(o + 8, o + 12), i * 4);
        uv1.set(v.subarray(o + 12, o + 14), i * 2);
    }
    attributes.position = new BufferAttribute(pos, 3);
    attributes.normal = new BufferAttribute(nrm, 3);
    attributes.uv = new BufferAttribute(uv, 2);
    // Unauthored tangent slots in the baked layout are all zero. Keep mixed or malformed data observable.
    if (tan.some(value => value !== 0)) attributes.tangent = new BufferAttribute(tan, 4);
    attributes.uv1 = new BufferAttribute(uv1, 2);
    if (colored) {
        const words = new Uint16Array(v.buffer, v.byteOffset, v.length * 2), colors = new Float32Array(n * 4);
        for (let i = 0; i < n; i++) for (let c = 0; c < 4; c++) colors[i * 4 + c] = colorHalf(words[i * 32 + 28 + c]!);
        attributes.color = new BufferAttribute(colors, 4);
    }
    return attributes;
}

// Only allocate block bounds for large, locally edited position streams. A removed extreme
// must shrink the box again. Recompute changed blocks, then union their current extrema.
const blockSize = 512;
const localBounds = new WeakMap<BufferGeometry, { version: number; layout: number; boxes: Box3[] }>();

function updateBlocks(g: BufferGeometry, p: BufferAttribute): Box3[] {
    const layout = geometryLayoutVersion(g), count = Math.ceil(p.count / blockSize);
    const old = localBounds.get(g), ranges: { start: number; end: number }[] = [];
    const partial = old && old.layout === layout && old.boxes.length === count && old.version !== p.version &&
        collectEdits(p, old.version, ranges);
    const boxes = partial ? old!.boxes : [];
    if (!partial) ranges.push({ start: 0, end: p.count });
    for (const { start, end } of ranges) {
        for (let block = Math.floor(start / blockSize); block * blockSize < end; block++) {
            const first = block * blockSize * 3;
            (boxes[block] ??= new Box3()).setFromArray(p.array.subarray(first, first + blockSize * 3));
        }
    }
    localBounds.set(g, { layout, boxes, version: p.version });
    return boxes;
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
        if (name === "position") this.boundingBox = this.boundingSphere = null;
        this.version++;
        return this;
    }
    getAttribute(name: string): BufferAttribute | undefined { return this.attributes[name]; }
    hasAttribute(name: string): boolean { return name in this.attributes; }
    deleteAttribute(name: string): this {
        const previous = this.attributes[name];
        delete this.attributes[name];
        this.track(previous);
        if (name === "position") this.boundingBox = this.boundingSphere = null;
        this.version++;
        return this;
    }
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
        const box = (this.boundingBox ??= new Box3());
        const p = this.attributes.position;
        if (p) box.setFromArray(p.array as Float32Array);
        return box;
    }
    computeBoundingSphere(): Sphere {
        const p = this.attributes.position;
        const blocks = p && p.itemSize === 3 && p.count >= 4096 && changes.has(p) ? updateBlocks(this, p) : null;
        const box = blocks ? (this.boundingBox ??= new Box3()).makeEmpty() : this.computeBoundingBox();
        if (blocks) for (const bounds of blocks) box.union(bounds);
        else localBounds.delete(this);
        const center = box.getCenter();
        let r2 = 0;
        if (p) {
            // Only skip a block when even its farthest box corner cannot increase the exact radius.
            const v = new Vector3();
            for (let block = 0; block < (blocks?.length ?? 1); block++) {
                const bounds = blocks?.[block];
                if (bounds) {
                    const { min, max } = bounds;
                    const dx = Math.max(center.x - min.x, max.x - center.x);
                    const dy = Math.max(center.y - min.y, max.y - center.y);
                    const dz = Math.max(center.z - min.z, max.z - center.z);
                    if (dx * dx + dy * dy + dz * dz <= r2) continue;
                }
                const start = block * blockSize, end = blocks ? Math.min(start + blockSize, p.count) : p.count;
                for (let i = start; i < end; i++) r2 = Math.max(r2, v.set(p.getX(i), p.getY(i), p.getZ(i)).distanceToSquared(center));
            }
        }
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

    /** Per-vertex tangents (xyz + handedness w) from positions, normals and UVs; needed for normal maps when the file has none. */
    computeTangents(): this {
        const p = this.attributes.position, nrm = this.attributes.normal, uv = this.attributes.uv;
        if (!p || !nrm || !uv) return this;
        const tan = new Float32Array(p.count * 3), bit = new Float32Array(p.count * 3), out = new Float32Array(p.count * 4);
        const n = this.indexCount;
        for (let i = 0; i + 2 < n; i += 3) {
            const idx = [0, 1, 2].map((k) => (this.index ? this.index.array[i + k] : i + k));
            const [i0, i1, i2] = idx;
            const x1 = p.getX(i1) - p.getX(i0), y1 = p.getY(i1) - p.getY(i0), z1 = p.getZ(i1) - p.getZ(i0);
            const x2 = p.getX(i2) - p.getX(i0), y2 = p.getY(i2) - p.getY(i0), z2 = p.getZ(i2) - p.getZ(i0);
            const s1 = uv.getX(i1) - uv.getX(i0), t1 = uv.getY(i1) - uv.getY(i0), s2 = uv.getX(i2) - uv.getX(i0), t2 = uv.getY(i2) - uv.getY(i0);
            const det = s1 * t2 - s2 * t1;
            if (det === 0) continue;
            const r = 1 / det;
            const tx = (t2 * x1 - t1 * x2) * r, ty = (t2 * y1 - t1 * y2) * r, tz = (t2 * z1 - t1 * z2) * r;
            const bx = (s1 * x2 - s2 * x1) * r, by = (s1 * y2 - s2 * y1) * r, bz = (s1 * z2 - s2 * z1) * r;
            for (const k of idx) { tan[k * 3] += tx; tan[k * 3 + 1] += ty; tan[k * 3 + 2] += tz; bit[k * 3] += bx; bit[k * 3 + 1] += by; bit[k * 3 + 2] += bz; }
        }
        const n3 = new Vector3(), t3 = new Vector3(), b3 = new Vector3();
        for (let i = 0; i < p.count; i++) {
            n3.set(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
            t3.set(tan[i * 3], tan[i * 3 + 1], tan[i * 3 + 2]);
            t3.addScaledVector(n3, -n3.dot(t3));
            if (t3.lengthSq() < 1e-12) {
                // Collapsed UV or unused pole: project an axis not parallel to the normal.
                if (Math.abs(n3.x) < 0.9) t3.set(1, 0, 0).addScaledVector(n3, -n3.x);
                else t3.set(0, 1, 0).addScaledVector(n3, -n3.y);
            }
            t3.normalize();
            b3.set(bit[i * 3], bit[i * 3 + 1], bit[i * 3 + 2]);
            const w = new Vector3().crossVectors(n3, t3).dot(b3) < 0 ? -1 : 1;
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
        g.name = this.name;
        return g;
    }
    /**
     * Moves every vertex by (x, y, z) meters, in place.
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
     * Multiplies the vertex positions by (x, y, z), in place. Normals are corrected for non-uniform scale.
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
     * Triangle winding is not changed (a mirroring matrix flips the faces; flip the index yourself if you need that).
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
            for (let i = 0; i < t.count; i++) {
                const x = t.getX(i), y = t.getY(i), z = t.getZ(i);
                const nx = e[0]! * x + e[4]! * y + e[8]! * z, ny = e[1]! * x + e[5]! * y + e[9]! * z, nz = e[2]! * x + e[6]! * y + e[10]! * z;
                const l = Math.hypot(nx, ny, nz) || 1;
                t.setXYZ(i, nx / l, ny / l, nz / l);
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
        g.name = this.name;
        return g;
    }
    dispose(): void {
        this.version++;
    }
}
