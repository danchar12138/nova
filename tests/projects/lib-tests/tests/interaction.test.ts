import { AnimationClip, Animator, Group, Matrix4, Physics, Skeleton, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

describe("motion queries", () => {
    it("world queries publish each change once and do not skip siblings or reparented descendants", () => {
        const scene = new Group(), a = new Group(), b = new Group(), tip = new Group(), other = new Group();
        scene.add(a, b); a.add(tip, other); b.position.x = -3;
        scene.updateMatrixWorld();
        const version = tip.worldVersion;
        a.position.x = 2;
        expect(tip.getWorldPosition().x).toBe(2);
        expect(tip.worldVersion).toBe(version + 1);
        scene.updateMatrixWorld();
        expect(tip.worldVersion).toBe(version + 1);
        expect(other.matrixWorld.elements[12]).toBe(2);
        b.add(tip);
        scene.updateMatrixWorld();
        expect(tip.matrixWorld.elements[12]).toBe(-3);
        tip.removeFromParent(); tip.updateMatrixWorld();
        expect(tip.matrixWorld.elements[12]).toBe(0);
        expect(tip.worldVersion).toBe(version + 3);
    });
    it("poses before marker callbacks and counts wrapped and reverse crossings", () => {
        const rig = new Skeleton(["hand"], [-1], [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
        const clip = new AnimationClip(rig, "move", 1, [{ node: 0, path: "translation", times: [0, 1], values: [0, 0, 0, 4, 0, 0] }]);
        const animator = new Animator(rig, [clip]), events: number[] = [];
        try {
            const stop = animator.onMarker("move", 0.25, n => {
                events.push(n);
                expect(animator.socketPosition("hand", new Matrix4(), new Vector3(0, 0, 1))).toEqual([1, 0, 1]);
            });
            animator.play("move"); animator.update(2.25);
            animator.speed = -1; animator.update(1);
            stop(); animator.update(1);
            expect(events).toEqual([3, -1]);
        } finally { animator.dispose(); rig.dispose(); }
    });
    it("casts through a thin obstacle and limits a camera without discrete probes", () => {
        const p = new Physics({ autoStep: false });
        try {
            const wall = p.addBody({ shape: "box", halfExtents: [1, 1, 0.02], motion: "static", position: [0, 0, 2] });
            const hit = p.sweepPath([[0, 1, 0], [0, 0, 0], [0, 0, 4]], 0.1)!;
            expect(hit.segment).toBe(1);
            expect(Math.abs(hit.distance - 2.88)).toBeLessThan(0.001);
            const camera = p.limitCamera([0, 0, 0], [0, 0, 4], 0.1, { margin: 0.1 });
            expect(Math.abs(camera.position[2] - 1.78)).toBeLessThan(0.001);
            expect(p.limitCamera([0, 0, 0], [0, 0, 4], 0.1, { ignore: wall }).hit).toBeNull();
        } finally { p.dispose(); }
    });
});
