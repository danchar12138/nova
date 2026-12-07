// Vector2 / Vector3 / Vector4 with the Three.js method names. Units follow PLAN section 4.5 (meters, radians).
import type { Matrix3, Matrix4 } from "./matrix";
import type { Quaternion } from "./quaternion";

/** A 2D vector. */
export class Vector2 {
    constructor(public x = 0, public y = 0) {}
    /** Alias of `x` (Three.js uses Vector2 for sizes). */
    get width(): number { return this.x; }
    set width(v: number) { this.x = v; }
    /** Alias of `y`. */
    get height(): number { return this.y; }
    set height(v: number) { this.y = v; }
    set(x: number, y: number): this { this.x = x; this.y = y; return this; }
    setScalar(s: number): this { this.x = s; this.y = s; return this; }
    copy(v: Vector2): this { this.x = v.x; this.y = v.y; return this; }
    clone(): Vector2 { return new Vector2(this.x, this.y); }
    add(v: Vector2): this { this.x += v.x; this.y += v.y; return this; }
    sub(v: Vector2): this { this.x -= v.x; this.y -= v.y; return this; }
    multiplyScalar(s: number): this { this.x *= s; this.y *= s; return this; }
    dot(v: Vector2): number { return this.x * v.x + this.y * v.y; }
    lengthSq(): number { return this.x * this.x + this.y * this.y; }
    length(): number { return Math.sqrt(this.lengthSq()); }
    normalize(): this { return this.multiplyScalar(1 / (this.length() || 1)); }
    lerp(v: Vector2, t: number): this { this.x += (v.x - this.x) * t; this.y += (v.y - this.y) * t; return this; }
    equals(v: Vector2): boolean { return this.x === v.x && this.y === v.y; }
    toArray(out: number[] = [], offset = 0): number[] { out[offset] = this.x; out[offset + 1] = this.y; return out; }
    fromArray(a: ArrayLike<number>, offset = 0): this { this.x = a[offset]; this.y = a[offset + 1]; return this; }
}

/** A 3D vector (+X right, +Y up, -Z forward). */
export class Vector3 {
    constructor(public x = 0, public y = 0, public z = 0) {}
    set(x: number, y: number, z: number): this { this.x = x; this.y = y; this.z = z; return this; }
    setScalar(s: number): this { this.x = s; this.y = s; this.z = s; return this; }
    setX(x: number): this { this.x = x; return this; }
    setY(y: number): this { this.y = y; return this; }
    setZ(z: number): this { this.z = z; return this; }
    copy(v: Vector3): this { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
    clone(): Vector3 { return new Vector3(this.x, this.y, this.z); }
    add(v: Vector3): this { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
    addScalar(s: number): this { this.x += s; this.y += s; this.z += s; return this; }
    addScaledVector(v: Vector3, s: number): this { this.x += v.x * s; this.y += v.y * s; this.z += v.z * s; return this; }
    addVectors(a: Vector3, b: Vector3): this { this.x = a.x + b.x; this.y = a.y + b.y; this.z = a.z + b.z; return this; }
    sub(v: Vector3): this { this.x -= v.x; this.y -= v.y; this.z -= v.z; return this; }
    subVectors(a: Vector3, b: Vector3): this { this.x = a.x - b.x; this.y = a.y - b.y; this.z = a.z - b.z; return this; }
    multiply(v: Vector3): this { this.x *= v.x; this.y *= v.y; this.z *= v.z; return this; }
    multiplyScalar(s: number): this { this.x *= s; this.y *= s; this.z *= s; return this; }
    divideScalar(s: number): this { return this.multiplyScalar(1 / s); }
    negate(): this { this.x = -this.x; this.y = -this.y; this.z = -this.z; return this; }
    dot(v: Vector3): number { return this.x * v.x + this.y * v.y + this.z * v.z; }
    cross(v: Vector3): this { return this.crossVectors(this, v); }
    crossVectors(a: Vector3, b: Vector3): this {
        const x = a.y * b.z - a.z * b.y, y = a.z * b.x - a.x * b.z, z = a.x * b.y - a.y * b.x;
        this.x = x; this.y = y; this.z = z;
        return this;
    }
    lengthSq(): number { return this.x * this.x + this.y * this.y + this.z * this.z; }
    length(): number { return Math.sqrt(this.lengthSq()); }
    normalize(): this { return this.divideScalar(this.length() || 1); }
    setLength(l: number): this { return this.normalize().multiplyScalar(l); }
    distanceTo(v: Vector3): number { return Math.sqrt(this.distanceToSquared(v)); }
    distanceToSquared(v: Vector3): number {
        const dx = this.x - v.x, dy = this.y - v.y, dz = this.z - v.z;
        return dx * dx + dy * dy + dz * dz;
    }
    min(v: Vector3): this { this.x = Math.min(this.x, v.x); this.y = Math.min(this.y, v.y); this.z = Math.min(this.z, v.z); return this; }
    max(v: Vector3): this { this.x = Math.max(this.x, v.x); this.y = Math.max(this.y, v.y); this.z = Math.max(this.z, v.z); return this; }
    clamp(lo: Vector3, hi: Vector3): this {
        this.x = Math.max(lo.x, Math.min(hi.x, this.x));
        this.y = Math.max(lo.y, Math.min(hi.y, this.y));
        this.z = Math.max(lo.z, Math.min(hi.z, this.z));
        return this;
    }
    lerp(v: Vector3, t: number): this {
        this.x += (v.x - this.x) * t; this.y += (v.y - this.y) * t; this.z += (v.z - this.z) * t;
        return this;
    }
    lerpVectors(a: Vector3, b: Vector3, t: number): this { return this.copy(a).lerp(b, t); }
    /** Reflects this vector about the (unit) `normal`. */
    reflect(normal: Vector3): this { return this.addScaledVector(normal, -2 * this.dot(normal)); }
    /** Angle to `v` in radians. */
    angleTo(v: Vector3): number {
        const d = Math.sqrt(this.lengthSq() * v.lengthSq());
        return d === 0 ? Math.PI / 2 : Math.acos(Math.max(-1, Math.min(1, this.dot(v) / d)));
    }
    applyMatrix3(m: Matrix3): this {
        const e = m.elements, x = this.x, y = this.y, z = this.z;
        this.x = e[0] * x + e[3] * y + e[6] * z;
        this.y = e[1] * x + e[4] * y + e[7] * z;
        this.z = e[2] * x + e[5] * y + e[8] * z;
        return this;
    }
    /** Transforms as a point (w = 1) and divides by w. */
    applyMatrix4(m: Matrix4): this {
        const e = m.elements, x = this.x, y = this.y, z = this.z;
        const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
        this.x = (e[0] * x + e[4] * y + e[8] * z + e[12]) * w;
        this.y = (e[1] * x + e[5] * y + e[9] * z + e[13]) * w;
        this.z = (e[2] * x + e[6] * y + e[10] * z + e[14]) * w;
        return this;
    }
    setFromSpherical(s: { radius: number; phi: number; theta: number }): this {
        const sin = Math.sin(s.phi) * s.radius;
        this.x = sin * Math.sin(s.theta); this.y = Math.cos(s.phi) * s.radius; this.z = sin * Math.cos(s.theta);
        return this;
    }
    fromBufferAttribute(attribute: { array: ArrayLike<number>; itemSize: number }, index: number): this {
        const o = index * attribute.itemSize;
        this.x = attribute.array[o]; this.y = attribute.array[o + 1]; this.z = attribute.array[o + 2];
        return this;
    }
    /** Transforms as a direction (w = 0) and normalizes (Three.js semantics). */
    transformDirection(m: Matrix4): this {
        const e = m.elements, x = this.x, y = this.y, z = this.z;
        this.x = e[0] * x + e[4] * y + e[8] * z;
        this.y = e[1] * x + e[5] * y + e[9] * z;
        this.z = e[2] * x + e[6] * y + e[10] * z;
        return this.normalize();
    }
    applyQuaternion(q: Quaternion): this {
        const x = this.x, y = this.y, z = this.z;
        const ix = q.w * x + q.y * z - q.z * y, iy = q.w * y + q.z * x - q.x * z;
        const iz = q.w * z + q.x * y - q.y * x, iw = -q.x * x - q.y * y - q.z * z;
        this.x = ix * q.w + iw * -q.x + iy * -q.z - iz * -q.y;
        this.y = iy * q.w + iw * -q.y + iz * -q.x - ix * -q.z;
        this.z = iz * q.w + iw * -q.z + ix * -q.y - iy * -q.x;
        return this;
    }
    setFromMatrixPosition(m: Matrix4): this { this.x = m.elements[12]; this.y = m.elements[13]; this.z = m.elements[14]; return this; }
    setFromMatrixColumn(m: Matrix4, i: number): this { return this.fromArray(m.elements, i * 4); }
    equals(v: Vector3): boolean { return this.x === v.x && this.y === v.y && this.z === v.z; }
    toArray(out: number[] = [], offset = 0): number[] { out[offset] = this.x; out[offset + 1] = this.y; out[offset + 2] = this.z; return out; }
    fromArray(a: ArrayLike<number>, offset = 0): this { this.x = a[offset]; this.y = a[offset + 1]; this.z = a[offset + 2]; return this; }
}

/**
 * A 4D vector.
 *
 * @example
 * const clip = new Vector4(p.x, p.y, p.z, 1).applyMatrix4(viewProjection);   // homogeneous clip space position
 */
export class Vector4 {
    constructor(public x = 0, public y = 0, public z = 0, public w = 1) {}
    set(x: number, y: number, z: number, w: number): this { this.x = x; this.y = y; this.z = z; this.w = w; return this; }
    copy(v: Vector4): this { this.x = v.x; this.y = v.y; this.z = v.z; this.w = v.w; return this; }
    clone(): Vector4 { return new Vector4(this.x, this.y, this.z, this.w); }
    add(v: Vector4): this { this.x += v.x; this.y += v.y; this.z += v.z; this.w += v.w; return this; }
    sub(v: Vector4): this { this.x -= v.x; this.y -= v.y; this.z -= v.z; this.w -= v.w; return this; }
    multiplyScalar(s: number): this { this.x *= s; this.y *= s; this.z *= s; this.w *= s; return this; }
    dot(v: Vector4): number { return this.x * v.x + this.y * v.y + this.z * v.z + this.w * v.w; }
    applyMatrix4(m: Matrix4): this {
        const e = m.elements, x = this.x, y = this.y, z = this.z, w = this.w;
        this.x = e[0] * x + e[4] * y + e[8] * z + e[12] * w;
        this.y = e[1] * x + e[5] * y + e[9] * z + e[13] * w;
        this.z = e[2] * x + e[6] * y + e[10] * z + e[14] * w;
        this.w = e[3] * x + e[7] * y + e[11] * z + e[15] * w;
        return this;
    }
    equals(v: Vector4): boolean { return this.x === v.x && this.y === v.y && this.z === v.z && this.w === v.w; }
    toArray(out: number[] = [], offset = 0): number[] {
        out[offset] = this.x; out[offset + 1] = this.y; out[offset + 2] = this.z; out[offset + 3] = this.w;
        return out;
    }
    fromArray(a: ArrayLike<number>, offset = 0): this {
        this.x = a[offset]; this.y = a[offset + 1]; this.z = a[offset + 2]; this.w = a[offset + 3];
        return this;
    }
}
