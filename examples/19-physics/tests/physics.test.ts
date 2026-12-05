// Physics checks: resting heights, queries, a character walking, and determinism (two runs, same state hash).
import { Physics } from "nova";
import { describe, expect, it } from "nova/test";
import { buildDemo } from "../src/scene";

function run(frames: number, threads = 0): string {
    const demo = buildDemo(undefined, { autoStep: false, threads });
    for (let i = 0; i < frames; i++) {
        if (i === 60) demo.ball.setVelocity([22, 4, 0]);
        demo.physics.step(1 / 60);
    }
    const hash = demo.physics.stateHash();
    demo.physics.dispose();
    return hash;
}

describe("physics", () => {
    it("a box dropped on the floor comes to rest on it", () => {
        const physics = new Physics({ autoStep: false });
        physics.addBody({ shape: "box", halfExtents: [10, 0.5, 10], position: [0, -0.5, 0], motion: "static" });
        const box = physics.addBody({ shape: "box", halfExtents: [0.5, 0.5, 0.5], position: [0, 3, 0] });
        for (let i = 0; i < 180; i++) physics.step(1 / 60);
        const s = box.state;
        expect(Math.abs(s.position![1]! - 0.5)).toBeLessThan(0.03);
        expect(s.active).toBe(false);   // fell asleep
        physics.dispose();
    });

    it("rays, sweeps and overlaps see the bodies", () => {
        const physics = new Physics({ autoStep: false });
        const floor = physics.addBody({ shape: "box", halfExtents: [10, 0.5, 10], position: [0, -0.5, 0], motion: "static", layer: 1 });
        const hit = physics.raycast([0, 5, 0], [0, -1, 0], 20);
        expect(hit?.body?.id).toBe(floor.id);
        expect(Math.abs(hit!.distance - 5)).toBeLessThan(1e-3);
        expect(Math.abs(hit!.normal[1] - 1)).toBeLessThan(1e-3);
        expect(physics.raycast([0, 5, 0], [0, -1, 0], 20, { layerMask: 1 })).toBe(null);   // layer 0 only
        const sweep = physics.sweepSphere([0, 5, 0], [0, -1, 0], 20, 0.5);
        expect(Math.abs(sweep!.distance - 4.5)).toBeLessThan(0.01);
        expect(physics.overlapSphere([0, 0.2, 0], 1).length).toBe(1);
        physics.dispose();
    });

    it("a character walks on the floor, stops at a wall and jumps", () => {
        const physics = new Physics({ autoStep: false });
        physics.addBody({ shape: "box", halfExtents: [20, 0.5, 20], position: [0, -0.5, 0], motion: "static" });
        physics.addBody({ shape: "box", halfExtents: [0.5, 2, 5], position: [5, 2, 0], motion: "static" });
        const c = physics.addCharacter({ position: [0, 0.2, 0] });
        let state = c.move({ velocity: [0, 0, 0] }, 1 / 60);
        for (let i = 0; i < 30; i++) state = c.move({ velocity: [0, 0, 0] }, 1 / 60);
        expect(state.onGround).toBe(true);
        expect(Math.abs(state.position![1]!)).toBeLessThan(0.05);
        for (let i = 0; i < 300; i++) { c.move({ velocity: [4, 0, 0] }, 1 / 60); physics.step(1 / 60); }
        expect(c.position[0]).toBeGreaterThan(3.5);
        expect(c.position[0]).toBeLessThan(4.4);   // the wall face is at x = 4.5, the capsule radius is 0.35
        c.teleport([-5, 0.1, 0]);
        for (let i = 0; i < 10; i++) c.move({ velocity: [0, 0, 0] }, 1 / 60);
        c.move({ velocity: [0, 0, 0], jumpSpeed: 5 }, 1 / 60);
        let peak = 0;
        for (let i = 0; i < 60; i++) { c.move({ velocity: [0, 0, 0] }, 1 / 60); peak = Math.max(peak, c.position[1]); }
        expect(peak).toBeGreaterThan(0.9);   // v^2 / 2g = 1.27 m
        physics.dispose();
    });

    it("the same scene gives the same state hash on every run", () => {
        const a = run(300);
        const b = run(300);
        const c = run(300);
        expect(a).toBe(b);
        expect(b).toBe(c);
        expect(run(300, 1)).toBe(a);   // one worker thread or many: same result
        expect(a).not.toBe(run(120));
    });
});
