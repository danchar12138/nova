// The 3D starter's logic without a window.
import { describe, expect, it } from "nova/test";
import { Spinner, orbitPosition } from "../src/scene";

describe("3d starter", () => {
    it("the spinner advances by speed times time and wraps around", () => {
        const s = new Spinner();
        s.step(0.5, 2);
        expect(s.angle).toBeCloseTo(1, 6);
        s.step(10, 2);
        expect(s.angle).toBeLessThan(Math.PI * 2);
    });

    it("the camera orbits at the given radius and height", () => {
        const [x, y, z] = orbitPosition(0.7, 5, 2.5);
        expect(y).toBe(2.5);
        expect(Math.hypot(x, z)).toBeCloseTo(5, 6);
    });
});
