// Quaternion and Euler angles (radians). Euler orders follow Three.js; the default is "XYZ".
import type { Matrix4 } from "./matrix";
import type { Vector3 } from "./vector";

/** Order in which the three Euler rotations are applied (Three.js naming); "XYZ" is the default. */
export type EulerOrder = "XYZ" | "YXZ" | "ZXY" | "ZYX" | "YZX" | "XZY";

/** A unit quaternion (x, y, z, w). */
export class Quaternion {
    /** Called after every change; Object3D uses it to keep `rotation` in sync. */
    _onChange: (() => void) | undefined;

    constructor(private _x = 0, private _y = 0, private _z = 0, private _w = 1) {}

    get x(): number { return this._x; }
    set x(v: number) { this._x = v; this._onChange?.(); }
    get y(): number { return this._y; }
    set y(v: number) { this._y = v; this._onChange?.(); }
    get z(): number { return this._z; }
    set z(v: number) { this._z = v; this._onChange?.(); }
    get w(): number { return this._w; }
    set w(v: number) { this._w = v; this._onChange?.(); }

    set(x: number, y: number, z: number, w: number): this {
        this._x = x; this._y = y; this._z = z; this._w = w;
        this._onChange?.();
        return this;
    }
    copy(q: Quaternion): this { return this.set(q._x, q._y, q._z, q._w); }
    clone(): Quaternion { return new Quaternion(this._x, this._y, this._z, this._w); }
    identity(): this { return this.set(0, 0, 0, 1); }
    length(): number { return Math.hypot(this._x, this._y, this._z, this._w); }
    normalize(): this {
        const l = this.length();
        return l === 0 ? this.set(0, 0, 0, 1) : this.set(this._x / l, this._y / l, this._z / l, this._w / l);
    }
    invert(): this { return this.set(-this._x, -this._y, -this._z, this._w); }
    conjugate(): this { return this.invert(); }
    dot(q: Quaternion): number { return this._x * q._x + this._y * q._y + this._z * q._z + this._w * q._w; }
    multiply(q: Quaternion): this { return this.multiplyQuaternions(this, q); }
    premultiply(q: Quaternion): this { return this.multiplyQuaternions(q, this); }
    multiplyQuaternions(a: Quaternion, b: Quaternion): this {
        const ax = a._x, ay = a._y, az = a._z, aw = a._w, bx = b._x, by = b._y, bz = b._z, bw = b._w;
        return this.set(
            ax * bw + aw * bx + ay * bz - az * by,
            ay * bw + aw * by + az * bx - ax * bz,
            az * bw + aw * bz + ax * by - ay * bx,
            aw * bw - ax * bx - ay * by - az * bz,
        );
    }
    /** Rotation of `angle` radians around the unit `axis`. */
    setFromAxisAngle(axis: Vector3, angle: number): this {
        const h = angle / 2, s = Math.sin(h);
        return this.set(axis.x * s, axis.y * s, axis.z * s, Math.cos(h));
    }
    setFromEuler(e: Euler): this {
        const c1 = Math.cos(e.x / 2), c2 = Math.cos(e.y / 2), c3 = Math.cos(e.z / 2);
        const s1 = Math.sin(e.x / 2), s2 = Math.sin(e.y / 2), s3 = Math.sin(e.z / 2);
        switch (e.order) {
            case "XYZ": return this.set(s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3);
            case "YXZ": return this.set(s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 - s1 * s2 * c3, c1 * c2 * c3 + s1 * s2 * s3);
            case "ZXY": return this.set(s1 * c2 * c3 - c1 * s2 * s3, c1 * s2 * c3 + s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3);
            case "ZYX": return this.set(s1 * c2 * c3 - c1 * s2 * s3, c1 * s2 * c3 + s1 * c2 * s3, c1 * c2 * s3 - s1 * s2 * c3, c1 * c2 * c3 + s1 * s2 * s3);
            case "YZX": return this.set(s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 + s1 * c2 * s3, c1 * c2 * s3 - s1 * s2 * c3, c1 * c2 * c3 - s1 * s2 * s3);
            case "XZY": return this.set(s1 * c2 * c3 - c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 + s1 * s2 * c3, c1 * c2 * c3 + s1 * s2 * s3);
        }
    }
    /** From the rotation part of `m` (must be a pure rotation, no scale). */
    setFromRotationMatrix(m: Matrix4): this {
        const e = m.elements;
        const m11 = e[0], m12 = e[4], m13 = e[8], m21 = e[1], m22 = e[5], m23 = e[9], m31 = e[2], m32 = e[6], m33 = e[10];
        const trace = m11 + m22 + m33;
        if (trace > 0) {
            const s = 0.5 / Math.sqrt(trace + 1);
            return this.set((m32 - m23) * s, (m13 - m31) * s, (m21 - m12) * s, 0.25 / s);
        }
        if (m11 > m22 && m11 > m33) {
            const s = 2 * Math.sqrt(1 + m11 - m22 - m33);
            return this.set(0.25 * s, (m12 + m21) / s, (m13 + m31) / s, (m32 - m23) / s);
        }
        if (m22 > m33) {
            const s = 2 * Math.sqrt(1 + m22 - m11 - m33);
            return this.set((m12 + m21) / s, 0.25 * s, (m23 + m32) / s, (m13 - m31) / s);
        }
        const s = 2 * Math.sqrt(1 + m33 - m11 - m22);
        return this.set((m13 + m31) / s, (m23 + m32) / s, 0.25 * s, (m21 - m12) / s);
    }
    /** Shortest-arc rotation taking the unit vector `from` to the unit vector `to`. */
    setFromUnitVectors(from: Vector3, to: Vector3): this {
        let r = from.x * to.x + from.y * to.y + from.z * to.z + 1;
        if (r < 1e-8) {
            r = 0;
            if (Math.abs(from.x) > Math.abs(from.z)) this.set(-from.y, from.x, 0, r);
            else this.set(0, -from.z, from.y, r);
        } else {
            this.set(from.y * to.z - from.z * to.y, from.z * to.x - from.x * to.z, from.x * to.y - from.y * to.x, r);
        }
        return this.normalize();
    }
    slerp(q: Quaternion, t: number): this {
        if (t === 0) return this;
        if (t === 1) return this.copy(q);
        let { _x: x, _y: y, _z: z, _w: w } = this;
        let cos = w * q._w + x * q._x + y * q._y + z * q._z;
        let qx = q._x, qy = q._y, qz = q._z, qw = q._w;
        if (cos < 0) { qx = -qx; qy = -qy; qz = -qz; qw = -qw; cos = -cos; }
        if (cos >= 0.9995) {
            return this.set(x + t * (qx - x), y + t * (qy - y), z + t * (qz - z), w + t * (qw - w)).normalize();
        }
        const sin = Math.sqrt(1 - cos * cos), half = Math.atan2(sin, cos);
        const a = Math.sin((1 - t) * half) / sin, b = Math.sin(t * half) / sin;
        x = x * a + qx * b; y = y * a + qy * b; z = z * a + qz * b; w = w * a + qw * b;
        return this.set(x, y, z, w);
    }
    angleTo(q: Quaternion): number { return 2 * Math.acos(Math.min(1, Math.abs(this.dot(q)))); }
    equals(q: Quaternion): boolean { return this._x === q._x && this._y === q._y && this._z === q._z && this._w === q._w; }
    toArray(out: number[] = [], offset = 0): number[] {
        out[offset] = this._x; out[offset + 1] = this._y; out[offset + 2] = this._z; out[offset + 3] = this._w;
        return out;
    }
    fromArray(a: ArrayLike<number>, offset = 0): this { return this.set(a[offset], a[offset + 1], a[offset + 2], a[offset + 3]); }
}

/** Euler angles in radians with a rotation order. */
export class Euler {
    _onChange: (() => void) | undefined;

    constructor(private _x = 0, private _y = 0, private _z = 0, private _order: EulerOrder = "XYZ") {}

    get x(): number { return this._x; }
    set x(v: number) { this._x = v; this._onChange?.(); }
    get y(): number { return this._y; }
    set y(v: number) { this._y = v; this._onChange?.(); }
    get z(): number { return this._z; }
    set z(v: number) { this._z = v; this._onChange?.(); }
    get order(): EulerOrder { return this._order; }
    set order(v: EulerOrder) { this._order = v; this._onChange?.(); }

    set(x: number, y: number, z: number, order: EulerOrder = this._order): this {
        this._x = x; this._y = y; this._z = z; this._order = order;
        this._onChange?.();
        return this;
    }
    copy(e: Euler): this { return this.set(e._x, e._y, e._z, e._order); }
    clone(): Euler { return new Euler(this._x, this._y, this._z, this._order); }
    /** From the rotation part of `m` (no scale). */
    setFromRotationMatrix(m: Matrix4, order: EulerOrder = this._order): this {
        const e = m.elements;
        const m11 = e[0], m12 = e[4], m13 = e[8], m21 = e[1], m22 = e[5], m23 = e[9], m31 = e[2], m32 = e[6], m33 = e[10];
        const clamp = (v: number) => Math.max(-1, Math.min(1, v));
        let x = 0, y = 0, z = 0;
        switch (order) {
            case "XYZ":
                y = Math.asin(clamp(m13));
                if (Math.abs(m13) < 0.9999999) { x = Math.atan2(-m23, m33); z = Math.atan2(-m12, m11); } else { x = Math.atan2(m32, m22); }
                break;
            case "YXZ":
                x = Math.asin(-clamp(m23));
                if (Math.abs(m23) < 0.9999999) { y = Math.atan2(m13, m33); z = Math.atan2(m21, m22); } else { y = Math.atan2(-m31, m11); }
                break;
            case "ZXY":
                x = Math.asin(clamp(m32));
                if (Math.abs(m32) < 0.9999999) { y = Math.atan2(-m31, m33); z = Math.atan2(-m12, m22); } else { z = Math.atan2(m21, m11); }
                break;
            case "ZYX":
                y = Math.asin(-clamp(m31));
                if (Math.abs(m31) < 0.9999999) { x = Math.atan2(m32, m33); z = Math.atan2(m21, m11); } else { z = Math.atan2(-m12, m22); }
                break;
            case "YZX":
                z = Math.asin(clamp(m21));
                if (Math.abs(m21) < 0.9999999) { x = Math.atan2(-m23, m22); y = Math.atan2(-m31, m11); } else { y = Math.atan2(m13, m33); }
                break;
            case "XZY":
                z = Math.asin(-clamp(m12));
                if (Math.abs(m12) < 0.9999999) { x = Math.atan2(m32, m22); y = Math.atan2(m13, m11); } else { x = Math.atan2(-m23, m33); }
                break;
        }
        return this.set(x, y, z, order);
    }
    setFromQuaternion(q: Quaternion, order: EulerOrder = this._order): this {
        const x = q.x, y = q.y, z = q.z, w = q.w;
        const xx = x * x, yy = y * y, zz = z * z;
        // Rotation matrix elements in Three's column-major layout, then reuse the matrix conversion.
        const el = new Array<number>(16).fill(0);
        el[0] = 1 - 2 * (yy + zz); el[1] = 2 * (x * y + z * w); el[2] = 2 * (x * z - y * w);
        el[4] = 2 * (x * y - z * w); el[5] = 1 - 2 * (xx + zz); el[6] = 2 * (y * z + x * w);
        el[8] = 2 * (x * z + y * w); el[9] = 2 * (y * z - x * w); el[10] = 1 - 2 * (xx + yy);
        el[15] = 1;
        return this.setFromRotationMatrix({ elements: el } as Matrix4, order);
    }
    equals(e: Euler): boolean { return this._x === e._x && this._y === e._y && this._z === e._z && this._order === e._order; }
}
