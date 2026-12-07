// Matrix3 / Matrix4: column vectors, column-major `elements` (same layout as Three.js and as Slang `column_major`).
import { Quaternion } from "./quaternion";
import { Vector3 } from "./vector";

/**
 * A 3x3 matrix (normal matrices, UV transforms). `set` takes arguments in row-major order, like Three.js.
 *
 * @example
 * const normalMatrix = new Matrix3().setFromMatrix4(mesh.matrixWorld).invert();   // upper-left 3x3, inverted
 */
export class Matrix3 {
    elements: number[] = [1, 0, 0, 0, 1, 0, 0, 0, 1];

    set(n11: number, n12: number, n13: number, n21: number, n22: number, n23: number, n31: number, n32: number, n33: number): this {
        const e = this.elements;
        e[0] = n11; e[3] = n12; e[6] = n13;
        e[1] = n21; e[4] = n22; e[7] = n23;
        e[2] = n31; e[5] = n32; e[8] = n33;
        return this;
    }
    identity(): this { return this.set(1, 0, 0, 0, 1, 0, 0, 0, 1); }
    copy(m: Matrix3): this { for (let i = 0; i < 9; i++) this.elements[i] = m.elements[i]; return this; }
    clone(): Matrix3 { return new Matrix3().copy(this); }
    /** Upper-left 3x3 of `m`. */
    setFromMatrix4(m: Matrix4): this {
        const e = m.elements;
        return this.set(e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]);
    }
    determinant(): number {
        const e = this.elements;
        return e[0] * (e[4] * e[8] - e[5] * e[7]) - e[3] * (e[1] * e[8] - e[2] * e[7]) + e[6] * (e[1] * e[5] - e[2] * e[4]);
    }
    invert(): this {
        const e = this.elements;
        const n11 = e[0], n21 = e[1], n31 = e[2], n12 = e[3], n22 = e[4], n32 = e[5], n13 = e[6], n23 = e[7], n33 = e[8];
        const t11 = n33 * n22 - n32 * n23, t12 = n32 * n13 - n33 * n12, t13 = n23 * n12 - n22 * n13;
        const det = n11 * t11 + n21 * t12 + n31 * t13;
        if (det === 0) return this.set(0, 0, 0, 0, 0, 0, 0, 0, 0);
        const d = 1 / det;
        e[0] = t11 * d;
        e[1] = (n31 * n23 - n33 * n21) * d;
        e[2] = (n32 * n21 - n31 * n22) * d;
        e[3] = t12 * d;
        e[4] = (n33 * n11 - n31 * n13) * d;
        e[5] = (n31 * n12 - n32 * n11) * d;
        e[6] = t13 * d;
        e[7] = (n21 * n13 - n23 * n11) * d;
        e[8] = (n22 * n11 - n21 * n12) * d;
        return this;
    }
    transpose(): this {
        const e = this.elements;
        let t = e[1]; e[1] = e[3]; e[3] = t;
        t = e[2]; e[2] = e[6]; e[6] = t;
        t = e[5]; e[5] = e[7]; e[7] = t;
        return this;
    }
    /** The matrix that transforms normals for model matrix `m`: inverse-transpose of its upper-left 3x3. */
    getNormalMatrix(m: Matrix4): this { return this.setFromMatrix4(m).invert().transpose(); }
    multiply(m: Matrix3): this {
        const a = this.elements.slice(), b = m.elements, e = this.elements;
        for (let c = 0; c < 3; c++) {
            for (let r = 0; r < 3; r++) e[c * 3 + r] = a[r] * b[c * 3] + a[3 + r] * b[c * 3 + 1] + a[6 + r] * b[c * 3 + 2];
        }
        return this;
    }
    toArray(out: number[] = [], offset = 0): number[] { for (let i = 0; i < 9; i++) out[offset + i] = this.elements[i]; return out; }
    fromArray(a: ArrayLike<number>, offset = 0): this { for (let i = 0; i < 9; i++) this.elements[i] = a[offset + i]; return this; }
}

/** A 4x4 transform matrix. `set` takes arguments in row-major order, like Three.js; `elements` is column-major. */
export class Matrix4 {
    elements: number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    set(
        n11: number, n12: number, n13: number, n14: number, n21: number, n22: number, n23: number, n24: number,
        n31: number, n32: number, n33: number, n34: number, n41: number, n42: number, n43: number, n44: number,
    ): this {
        const e = this.elements;
        e[0] = n11; e[4] = n12; e[8] = n13; e[12] = n14;
        e[1] = n21; e[5] = n22; e[9] = n23; e[13] = n24;
        e[2] = n31; e[6] = n32; e[10] = n33; e[14] = n34;
        e[3] = n41; e[7] = n42; e[11] = n43; e[15] = n44;
        return this;
    }
    identity(): this { return this.set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1); }
    copy(m: Matrix4): this { for (let i = 0; i < 16; i++) this.elements[i] = m.elements[i]; return this; }
    clone(): Matrix4 { return new Matrix4().copy(this); }
    multiply(m: Matrix4): this { return this.multiplyMatrices(this, m); }
    premultiply(m: Matrix4): this { return this.multiplyMatrices(m, this); }
    multiplyMatrices(a: Matrix4, b: Matrix4): this {
        const ae = a.elements.slice(), be = b.elements.slice(), e = this.elements;
        for (let c = 0; c < 4; c++) {
            for (let r = 0; r < 4; r++) {
                e[c * 4 + r] = ae[r] * be[c * 4] + ae[4 + r] * be[c * 4 + 1] + ae[8 + r] * be[c * 4 + 2] + ae[12 + r] * be[c * 4 + 3];
            }
        }
        return this;
    }
    multiplyScalar(s: number): this { for (let i = 0; i < 16; i++) this.elements[i] *= s; return this; }
    transpose(): this {
        const e = this.elements;
        for (let r = 0; r < 4; r++) {
            for (let c = r + 1; c < 4; c++) { const t = e[c * 4 + r]; e[c * 4 + r] = e[r * 4 + c]; e[r * 4 + c] = t; }
        }
        return this;
    }
    determinant(): number {
        const e = this.elements;
        const n11 = e[0], n21 = e[1], n31 = e[2], n41 = e[3], n12 = e[4], n22 = e[5], n32 = e[6], n42 = e[7];
        const n13 = e[8], n23 = e[9], n33 = e[10], n43 = e[11], n14 = e[12], n24 = e[13], n34 = e[14], n44 = e[15];
        return (
            n41 * (+n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34) +
            n42 * (+n11 * n23 * n34 - n11 * n24 * n33 + n14 * n21 * n33 - n13 * n21 * n34 + n13 * n24 * n31 - n14 * n23 * n31) +
            n43 * (+n11 * n24 * n32 - n11 * n22 * n34 - n14 * n21 * n32 + n12 * n21 * n34 + n14 * n22 * n31 - n12 * n24 * n31) +
            n44 * (-n13 * n22 * n31 - n11 * n23 * n32 + n11 * n22 * n33 + n13 * n21 * n32 - n12 * n21 * n33 + n12 * n23 * n31)
        );
    }
    /** Inverts in place; a singular matrix becomes all zeros (as in Three.js). */
    invert(): this {
        const e = this.elements;
        const n11 = e[0], n21 = e[1], n31 = e[2], n41 = e[3], n12 = e[4], n22 = e[5], n32 = e[6], n42 = e[7];
        const n13 = e[8], n23 = e[9], n33 = e[10], n43 = e[11], n14 = e[12], n24 = e[13], n34 = e[14], n44 = e[15];
        const t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43 - n23 * n32 * n44 + n22 * n33 * n44;
        const t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43 + n13 * n32 * n44 - n12 * n33 * n44;
        const t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43 - n13 * n22 * n44 + n12 * n23 * n44;
        const t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34;
        const det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14;
        if (det === 0) return this.set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
        const d = 1 / det;
        e[0] = t11 * d;
        e[1] = (n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44 - n21 * n33 * n44) * d;
        e[2] = (n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44 + n21 * n32 * n44) * d;
        e[3] = (n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43 - n21 * n32 * n43) * d;
        e[4] = t12 * d;
        e[5] = (n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44 + n11 * n33 * n44) * d;
        e[6] = (n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44 - n11 * n32 * n44) * d;
        e[7] = (n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43 + n11 * n32 * n43) * d;
        e[8] = t13 * d;
        e[9] = (n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44 - n11 * n23 * n44) * d;
        e[10] = (n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44 + n11 * n22 * n44) * d;
        e[11] = (n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43 - n11 * n22 * n43) * d;
        e[12] = t14 * d;
        e[13] = (n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34 + n11 * n23 * n34) * d;
        e[14] = (n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34 - n11 * n22 * n34) * d;
        e[15] = (n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33 + n11 * n22 * n33) * d;
        return this;
    }
    setPosition(x: number | Vector3, y = 0, z = 0): this {
        const e = this.elements;
        if (typeof x === "number") { e[12] = x; e[13] = y; e[14] = z; } else { e[12] = x.x; e[13] = x.y; e[14] = x.z; }
        return this;
    }
    makeTranslation(x: number | Vector3, y = 0, z = 0): this {
        const v = typeof x === "number" ? { x, y, z } : x;
        return this.set(1, 0, 0, v.x, 0, 1, 0, v.y, 0, 0, 1, v.z, 0, 0, 0, 1);
    }
    makeScale(x: number, y: number, z: number): this { return this.set(x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1); }
    makeRotationX(t: number): this { const c = Math.cos(t), s = Math.sin(t); return this.set(1, 0, 0, 0, 0, c, -s, 0, 0, s, c, 0, 0, 0, 0, 1); }
    makeRotationY(t: number): this { const c = Math.cos(t), s = Math.sin(t); return this.set(c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, 0, 0, 0, 1); }
    makeRotationZ(t: number): this { const c = Math.cos(t), s = Math.sin(t); return this.set(c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1); }
    makeRotationFromQuaternion(q: Quaternion): this { return this.compose(new Vector3(), q, new Vector3(1, 1, 1)); }
    /** Copies the rotation of `m` with the scale removed. */
    extractRotation(m: Matrix4): this {
        const e = this.elements, f = m.elements;
        const sx = 1 / Math.hypot(f[0], f[1], f[2]), sy = 1 / Math.hypot(f[4], f[5], f[6]), sz = 1 / Math.hypot(f[8], f[9], f[10]);
        e[0] = f[0] * sx; e[1] = f[1] * sx; e[2] = f[2] * sx; e[3] = 0;
        e[4] = f[4] * sy; e[5] = f[5] * sy; e[6] = f[6] * sy; e[7] = 0;
        e[8] = f[8] * sz; e[9] = f[9] * sz; e[10] = f[10] * sz; e[11] = 0;
        e[12] = 0; e[13] = 0; e[14] = 0; e[15] = 1;
        return this;
    }
    /** Builds T * R * S. */
    compose(position: Vector3, q: Quaternion, scale: Vector3): this {
        const e = this.elements;
        const x = q.x, y = q.y, z = q.z, w = q.w;
        const x2 = x + x, y2 = y + y, z2 = z + z;
        const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2, wx = w * x2, wy = w * y2, wz = w * z2;
        const sx = scale.x, sy = scale.y, sz = scale.z;
        e[0] = (1 - (yy + zz)) * sx; e[1] = (xy + wz) * sx; e[2] = (xz - wy) * sx; e[3] = 0;
        e[4] = (xy - wz) * sy; e[5] = (1 - (xx + zz)) * sy; e[6] = (yz + wx) * sy; e[7] = 0;
        e[8] = (xz + wy) * sz; e[9] = (yz - wx) * sz; e[10] = (1 - (xx + yy)) * sz; e[11] = 0;
        e[12] = position.x; e[13] = position.y; e[14] = position.z; e[15] = 1;
        return this;
    }
    /** Splits into translation, rotation and scale (assumes no shear). */
    decompose(position: Vector3, quaternion: Quaternion, scale: Vector3): this {
        const e = this.elements;
        let sx = Math.hypot(e[0], e[1], e[2]);
        const sy = Math.hypot(e[4], e[5], e[6]), sz = Math.hypot(e[8], e[9], e[10]);
        if (this.determinant() < 0) sx = -sx;
        position.set(e[12], e[13], e[14]);
        const rot = new Matrix4().copy(this);
        const r = rot.elements;
        const isx = 1 / sx, isy = 1 / sy, isz = 1 / sz;
        r[0] *= isx; r[1] *= isx; r[2] *= isx;
        r[4] *= isy; r[5] *= isy; r[6] *= isy;
        r[8] *= isz; r[9] *= isz; r[10] *= isz;
        quaternion.setFromRotationMatrix(rot);
        scale.set(sx, sy, sz);
        return this;
    }
    /** Sets the rotation part so that +Z points from `target` to `eye` (an object at `eye` looking down -Z at `target`). Three.js semantics and argument order. */
    lookAt(eye: Vector3, target: Vector3, up: Vector3): this {
        const e = this.elements;
        const z = new Vector3().subVectors(eye, target);
        if (z.lengthSq() === 0) z.z = 1;
        z.normalize();
        const x = new Vector3().crossVectors(up, z);
        if (x.lengthSq() === 0) {
            if (Math.abs(up.z) === 1) z.x += 0.0001; else z.z += 0.0001;
            z.normalize();
            x.crossVectors(up, z);
        }
        x.normalize();
        const y = new Vector3().crossVectors(z, x);
        e[0] = x.x; e[4] = y.x; e[8] = z.x;
        e[1] = x.y; e[5] = y.y; e[9] = z.y;
        e[2] = x.z; e[6] = y.z; e[10] = z.z;
        return this;
    }
    /** OpenGL-style frustum, clip z in [-1, 1] (Three.js `makePerspective`). The renderer uses {@link makePerspectiveInfiniteReverseZ}. */
    makePerspective(left: number, right: number, top: number, bottom: number, near: number, far: number): this {
        const x = (2 * near) / (right - left), y = (2 * near) / (top - bottom);
        const a = (right + left) / (right - left), b = (top + bottom) / (top - bottom);
        const c = -(far + near) / (far - near), d = (-2 * far * near) / (far - near);
        return this.set(x, 0, a, 0, 0, y, b, 0, 0, 0, c, d, 0, 0, -1, 0);
    }
    /** nova's projection (PLAN 4.5): infinite far plane, reverse Z (near = 1, far = 0), clip z in [0, 1]. */
    makePerspectiveInfiniteReverseZ(fovYRadians: number, aspect: number, near: number): this {
        const f = 1 / Math.tan(fovYRadians / 2);
        return this.set(f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, near, 0, 0, -1, 0);
    }
    /** Orthographic projection with reverse Z (near = 1, far = 0), clip z in [0, 1]. */
    makeOrthographicReverseZ(left: number, right: number, top: number, bottom: number, near: number, far: number): this {
        const w = 1 / (right - left), h = 1 / (top - bottom), p = 1 / (far - near);
        return this.set(2 * w, 0, 0, -(right + left) * w, 0, 2 * h, 0, -(top + bottom) * h, 0, 0, p, far * p, 0, 0, 0, 1);
    }
    /** OpenGL-style orthographic projection (Three.js `makeOrthographic`). */
    makeOrthographic(left: number, right: number, top: number, bottom: number, near: number, far: number): this {
        const w = 1 / (right - left), h = 1 / (top - bottom), p = 1 / (far - near);
        return this.set(2 * w, 0, 0, -(right + left) * w, 0, 2 * h, 0, -(top + bottom) * h, 0, 0, -2 * p, -(far + near) * p, 0, 0, 0, 1);
    }
    getMaxScaleOnAxis(): number {
        const e = this.elements;
        return Math.sqrt(Math.max(e[0] ** 2 + e[1] ** 2 + e[2] ** 2, e[4] ** 2 + e[5] ** 2 + e[6] ** 2, e[8] ** 2 + e[9] ** 2 + e[10] ** 2));
    }
    equals(m: Matrix4): boolean { for (let i = 0; i < 16; i++) if (this.elements[i] !== m.elements[i]) return false; return true; }
    toArray(out: number[] = [], offset = 0): number[] { for (let i = 0; i < 16; i++) out[offset + i] = this.elements[i]; return out; }
    fromArray(a: ArrayLike<number>, offset = 0): this { for (let i = 0; i < 16; i++) this.elements[i] = a[offset + i]; return this; }
}
