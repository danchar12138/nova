// Small vector and quaternion helpers of the character code (arrays [x, y, z] and [x, y, z, w]).
/** A vector [x, y, z]. */
export type V3 = [number, number, number];
/** A unit quaternion [x, y, z, w]. */
export type Q4 = [number, number, number, number];

/** Sum of two vectors. */
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
/** Difference `a - b` of two vectors. */
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
/** Vector `a` scaled by the number `k`. */
export const mul = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
/** Dot product of two vectors. */
export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** Cross product `a x b` (right handed). */
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
/** Length of a vector. */
export const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
/**
 * Unit vector in the direction of `a` ([0, 1, 0] when `a` is too short).
 *
 * @example
 * const up = norm([0, 3, 0]);   // [0, 1, 0]
 */
export const norm = (a: V3): V3 => { const l = len(a); return l > 1e-12 ? mul(a, 1 / l) : [0, 1, 0]; };
/**
 * Quaternion product `a * b`: applies `b` first, then `a`.
 *
 * @example
 * const q = qmul(a, b);   // rotate by b, then a
 */
export const qmul = (a: Q4, b: Q4): Q4 => [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
/**
 * Inverse of a unit quaternion (its conjugate).
 *
 * @example
 * const identity = qmul(qinv(q), q);   // [0, 0, 0, 1]
 */
export const qinv = (q: Q4): Q4 => [-q[0], -q[1], -q[2], q[3]];
/**
 * Quaternion for a rotation of `angle` radians about the unit vector `axis`.
 *
 * @example
 * const quarterTurn = qaxis([0, 1, 0], Math.PI / 2);   // 90 degrees about +Y
 */
export const qaxis = (axis: V3, angle: number): Q4 => { const s = Math.sin(angle / 2); return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)]; };
/**
 * Rotates the vector `v` by the quaternion `q`.
 *
 * @example
 * const v = qrot(qaxis([0, 1, 0], Math.PI / 2), [0, 0, 1]);   // about [1, 0, 0]
 */
export const qrot = (q: Q4, v: V3): V3 => {
    const u: V3 = [q[0], q[1], q[2]];
    const t = mul(cross(u, v), 2);
    return add(add(v, mul(t, q[3])), cross(u, t));
};
/**
 * Shortest rotation that turns the direction `a` into the direction `b` (inputs are normalized; for opposite directions a half turn about a perpendicular axis).
 *
 * @example
 * const q = qfromTo([0, 0, 1], [1, 0, 0]);   // turns +Z onto +X
 */
export const qfromTo = (a: V3, b: V3): Q4 => {
    a = norm(a); b = norm(b);
    const d = dot(a, b);
    if (d <= -1 + 1e-12) {
        const axis = norm(Math.abs(a[0]) > Math.abs(a[2]) ? [-a[1], a[0], 0] : [0, -a[2], a[1]]);
        return [axis[0], axis[1], axis[2], 0];
    }
    const c = cross(a, b);
    const l = Math.hypot(c[0], c[1], c[2], 1 + d);
    return [c[0] / l, c[1] / l, c[2] / l, (1 + d) / l];
};
/** Smoothstep: 0 at or below `a`, 1 at or above `b`, a smooth cubic ramp between. */
export const smooth = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
