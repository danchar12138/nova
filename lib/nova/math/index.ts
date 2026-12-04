// nova/math: the L3 math classes with Three.js names. Right-handed, +Y up, camera looks down -Z, radians, meters.
export { Vector2, Vector3, Vector4 } from "./vector";
export { Quaternion, Euler, type EulerOrder } from "./quaternion";
export { Matrix3, Matrix4 } from "./matrix";
export { Color } from "./color";
export { Spherical } from "./spherical";
export { Box3, Sphere, Plane, Ray, Frustum } from "./shapes";

/** Scalar helpers (Three.js `MathUtils`). */
export const MathUtils = {
    DEG2RAD: Math.PI / 180,
    RAD2DEG: 180 / Math.PI,
    clamp: (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v)),
    lerp: (a: number, b: number, t: number): number => a + (b - a) * t,
    inverseLerp: (a: number, b: number, v: number): number => (a !== b ? (v - a) / (b - a) : 0),
    smoothstep: (x: number, lo: number, hi: number): number => {
        if (x <= lo) return 0;
        if (x >= hi) return 1;
        const t = (x - lo) / (hi - lo);
        return t * t * (3 - 2 * t);
    },
    degToRad: (d: number): number => d * (Math.PI / 180),
    radToDeg: (r: number): number => r * (180 / Math.PI),
    isPowerOfTwo: (v: number): boolean => (v & (v - 1)) === 0 && v !== 0,
    ceilPowerOfTwo: (v: number): number => Math.pow(2, Math.ceil(Math.log2(v))),
    euclideanModulo: (n: number, m: number): number => ((n % m) + m) % m,
};
