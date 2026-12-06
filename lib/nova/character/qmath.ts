// Small vector and quaternion helpers of the character code (arrays [x, y, z] and [x, y, z, w]).
export type V3 = [number, number, number];
export type Q4 = [number, number, number, number];

export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: V3): V3 => { const l = len(a); return l > 1e-12 ? mul(a, 1 / l) : [0, 1, 0]; };
export const qmul = (a: Q4, b: Q4): Q4 => [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
export const qinv = (q: Q4): Q4 => [-q[0], -q[1], -q[2], q[3]];
export const qaxis = (axis: V3, angle: number): Q4 => { const s = Math.sin(angle / 2); return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)]; };
export const qrot = (q: Q4, v: V3): V3 => {
    const u: V3 = [q[0], q[1], q[2]];
    const t = mul(cross(u, v), 2);
    return add(add(v, mul(t, q[3])), cross(u, t));
};
export const qfromTo = (a: V3, b: V3): Q4 => {
    a = norm(a); b = norm(b);
    const d = dot(a, b);
    if (d < -0.999999) return [1, 0, 0, 0];
    const c = cross(a, b);
    const l = Math.hypot(c[0], c[1], c[2], 1 + d);
    return [c[0] / l, c[1] / l, c[2] / l, (1 + d) / l];
};
export const smooth = (a: number, b: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

