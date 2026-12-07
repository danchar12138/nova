// Small geometry helpers that the engine's BufferGeometry does not have.
import type { BufferGeometry } from "nova";

/** Rotates a geometry (positions and normals) about the x axis by `angle` radians, in place. */
export function rotateX<T extends BufferGeometry>(g: T, angle: number): T {
    const c = Math.cos(angle), s = Math.sin(angle);
    for (const name of ["position", "normal"]) {
        const a = g.attributes[name];
        if (!a) continue;
        const arr = a.array as Float32Array;
        for (let i = 0; i < arr.length; i += 3) {
            const y = arr[i + 1]!, z = arr[i + 2]!;
            arr[i + 1] = y * c - z * s;
            arr[i + 2] = y * s + z * c;
        }
    }
    g.boundingBox = g.boundingSphere = null;
    g.version++;
    return g;
}
