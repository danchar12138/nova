import { fitShadowCascades, PerspectiveCamera, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

describe("directional shadow fit", () => {
    it("covers all corners and agrees with all six culling planes for custom splits and rotated cameras", () => {
        const camera = new PerspectiveCamera(90, 1.5, 0.2, 2000);
        camera.position.set(11, -24, 13);
        camera.lookAt(3, 5, -2);
        camera.updateMatrixWorld();
        for (const dir of [new Vector3(2, -1, 7), new Vector3(0, 3, 0)]) {
            const maps = fitShadowCascades(camera, dir, [0.25, 70, 1500], 32);
            expect(maps.length).toBe(3);
            for (const { near, far, clipFromWorld: m, planes } of maps) {
                for (const z of [near, far]) for (const x of [-1.5, 1.5]) for (const y of [-1, 1]) {
                    const point = new Vector3(x * z, y * z, -z).applyMatrix4(camera.matrixWorld);
                    const dot = (a: number, b: number, c: number, d: number) => a * point.x + b * point.y + c * point.z + d;
                    const axis = (i: number) => dot(m[i]!, m[i + 4]!, m[i + 8]!, m[i + 12]!);
                    expect(Math.abs(axis(0))).toBeLessThan(1.00002);
                    expect(Math.abs(axis(1))).toBeLessThan(1.00002);
                    expect(Math.abs(axis(2) - 0.5)).toBeLessThan(0.50002);
                    for (let i = 0; i < 24; i += 4) {
                        expect(dot(planes[i]!, planes[i + 1]!, planes[i + 2]!, planes[i + 3]!)).toBeGreaterThan(-0.001);
                    }
                }
            }
        }
    });
    it("snaps subpixel motion and extends only for overlapping upstream bounds", () => {
        const camera = new PerspectiveCamera(60, 1, 0.1, 100);
        const fit = (bounds: number[]) => fitShadowCascades(camera, { x: 0, y: 0, z: -1 }, [5], 512, new Float64Array(bounds))[0]!;
        const first = fit([]);
        camera.position.x = first.texelWorld * 0.49;
        camera.updateMatrixWorld();
        const off = fit([100, 0, 9000, 2, 0, 0, -7000, 2]);
        expect(Array.from(off.clipFromWorld)).toEqual(Array.from(first.clipFromWorld));
        const remote = fit([0, 0, 9000, 2]);
        expect(remote.depthRange).toBeGreaterThan(9002);
        expect(remote.texelWorld).toBe(first.texelWorld);
        expect(remote.planes[19]).toBe(9002);
    });
    it("rejects invalid projections and untrustworthy bounds", () => {
        const camera = new PerspectiveCamera();
        const dir = new Vector3(1, 0, 0);
        expect(() => fitShadowCascades(camera, dir, [1, 1], 32)).toThrow("split 1");
        expect(() => fitShadowCascades(camera, dir, [20], 1)).toThrow("resolution");
        expect(() => fitShadowCascades(camera, new Vector3(), [20], 32)).toThrow("direction");
        expect(() => fitShadowCascades(camera, dir, [20], 32, new Float32Array([0, 0, 0, -1]))).toThrow("caster 0");
        expect(() => fitShadowCascades(camera, dir, [20], 32, new Float32Array(3))).toThrow("radius");
    });
});
