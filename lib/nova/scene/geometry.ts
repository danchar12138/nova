// BufferGeometry and BufferAttribute (Three.js names). Attributes: "position" (3), "normal" (3), "uv" (2), "uv1" (2),
// "tangent" (4), "color" (4 or 3). The index is a Uint16Array or Uint32Array.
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

/** A typed array interpreted as items of `itemSize` numbers. */
export class BufferAttribute {
    readonly isBufferAttribute = true;
    version = 0;
    constructor(public array: TypedArray, public itemSize: number, public normalized = false) {
        if (!Number.isSafeInteger(itemSize) || itemSize < 1 || array.length % itemSize !== 0) throw new Error(`BufferAttribute: array length ${array.length} is not a multiple of itemSize ${itemSize}`);
    }
    get count(): number { return this.array.length / this.itemSize; }
    /** Mark once after a batch of in-place edits. Invalidates dependent uploads on all owners, position
     * bounds and stale index groupings. Use setAttribute/setIndex to attach streams to their owners. */
    set needsUpdate(v: boolean) {
        if (!v) return;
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

/** Vertex and index data of a mesh. Use {@link EditableMesh.fromGeometry} for topology editing or
 * {@link GpuGeometryCache} for custom shader draws. Sample surfaces with {@link MeshSurfaceSampler}. Mark changed streams with BufferAttribute.needsUpdate. */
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
        const box = this.computeBoundingBox();
        const sphere = (this.boundingSphere ??= new Sphere());
        const center = box.getCenter();
        let r2 = 0;
        const p = this.attributes.position;
        if (p) {
            const v = new Vector3();
            for (let i = 0; i < p.count; i++) r2 = Math.max(r2, v.set(p.getX(i), p.getY(i), p.getZ(i)).distanceToSquared(center));
        }
        return sphere.set(center, Math.sqrt(r2));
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
