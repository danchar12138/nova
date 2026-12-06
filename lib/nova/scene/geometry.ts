// BufferGeometry and BufferAttribute (Three.js names). Attributes: "position" (3), "normal" (3), "uv" (2), "uv1" (2),
// "tangent" (4), "color" (4 or 3). The index is a Uint16Array or Uint32Array.
import { Box3, Sphere, Vector3 } from "../math";

let nextGeometryId = 1;

/** The array types a BufferAttribute can hold. */
export type TypedArray = Float32Array | Uint32Array | Uint16Array | Uint8Array | Int32Array;

/** A typed array interpreted as items of `itemSize` numbers. */
export class BufferAttribute {
    readonly isBufferAttribute = true;
    version = 0;
    constructor(public array: TypedArray, public itemSize: number, public normalized = false) {
        if (array.length % itemSize !== 0) throw new Error(`BufferAttribute: array length ${array.length} is not a multiple of itemSize ${itemSize}`);
    }
    get count(): number { return this.array.length / this.itemSize; }
    set needsUpdate(v: boolean) { if (v) this.version++; }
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

/** Vertex and index data of a mesh. */
export class BufferGeometry {
    readonly isBufferGeometry = true;
    readonly id = nextGeometryId++;
    name = "";
    type = "BufferGeometry";
    index: BufferAttribute | null = null;
    attributes: Record<string, BufferAttribute> = {};
    boundingBox: Box3 | null = null;
    boundingSphere: Sphere | null = null;
    /** Incremented when attributes or the index change; the renderer re-uploads when it differs. */
    version = 0;

    setAttribute(name: string, attribute: BufferAttribute): this { this.attributes[name] = attribute; this.version++; return this; }
    getAttribute(name: string): BufferAttribute | undefined { return this.attributes[name]; }
    hasAttribute(name: string): boolean { return name in this.attributes; }
    deleteAttribute(name: string): this { delete this.attributes[name]; this.version++; return this; }
    setIndex(index: BufferAttribute | ArrayLike<number> | null): this {
        if (index === null) this.index = null;
        else if (index instanceof BufferAttribute) this.index = index;
        else {
            const wide = Array.prototype.some.call(index, (v: number) => v > 65535);
            this.index = new BufferAttribute(wide ? Uint32Array.from(index) : Uint16Array.from(index), 1);
        }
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
            if (t3.lengthSq() < 1e-12) t3.set(1, 0, 0).addScaledVector(n3, -n3.x);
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
    translate(x: number, y: number, z: number): this {
        const p = this.attributes.position;
        for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) + x, p.getY(i) + y, p.getZ(i) + z);
        this.boundingBox = this.boundingSphere = null;
        this.version++;
        return this;
    }
    scale(x: number, y: number, z: number): this {
        const p = this.attributes.position;
        for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) * x, p.getY(i) * y, p.getZ(i) * z);
        this.boundingBox = this.boundingSphere = null;
        this.version++;
        return this;
    }
    clone(): BufferGeometry {
        const g = new (this.constructor as new () => BufferGeometry)();
        for (const [k, v] of Object.entries(this.attributes)) g.attributes[k] = v.clone();
        g.index = this.index?.clone() ?? null;
        g.name = this.name;
        return g;
    }
    dispose(): void {
        this.version++;
    }
}
