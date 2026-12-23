import { AnimationClip, Animator, AudioSystem, Group, Matrix4, Physics, Skeleton, Vector3 } from "nova";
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

describe("world space constraints", () => {
    it("keeps linked feet and the collision capsule together through a transformed parent", () => {
        const p = new Physics({ autoStep: false });
        try {
            p.addBody({ shape: "box", motion: "static", position: [0, -0.5, 0], halfExtents: [10, 0.5, 10] });
            p.addBody({ shape: "box", motion: "static", position: [3, 1, -2], halfExtents: [1, 1, 0.02] });
            const parent = new Group(), feet = new Group();
            parent.position.x = 1;
            parent.scale.set(3, 1, 2);
            parent.rotation.y = Math.PI / 2;
            parent.add(feet);
            feet.position.z = 1;
            const controller = p.addCharacter({ object: feet, radius: 0.35 });
            expect(controller.position[0]).toBeCloseTo(3, 5);
            for (let i = 0; i < 60; ++i) {
                if (i === 10) parent.rotation.y += 0.7;
                controller.move({ velocity: [0, 0, -6] }, 1 / 60);
                p.step(1 / 60);
                const world = feet.getWorldPosition();
                expect(world.x).toBeCloseTo(controller.position[0], 5);
                expect(world.z).toBeCloseTo(controller.position[2], 5);
            }
            expect(Math.abs(controller.position[2] + 1.63)).toBeLessThan(0.06);
            controller.teleport([4, 3, 2]);
            expect(feet.getWorldPosition().distanceTo(new Vector3(4, 3, 2))).toBeLessThan(0.00001);
        } finally { p.dispose(); }
    });
    it("publishes a fresh pose and velocity at teleport without changing earlier snapshots", () => {
        const p = new Physics({ autoStep: false });
        try {
            const feet = new Group();
            const controller = p.addCharacter({ object: feet, position: [1, 2, 3] });
            const before = controller.move({ velocity: [3, 0, 0] }, 1 / 60);
            controller.teleport([7, 4, 2]);
            expect(controller.state.position).toEqual([7, 4, 2]);
            expect(controller.state.velocity).toEqual([0, 0, 0]);
            expect(before.position![0]! < 2).toBe(true);
        } finally { p.dispose(); }
    });
    it("synchronizes an explicit spawn immediately and rejects singular parent transforms before moving", () => {
        const p = new Physics({ autoStep: false });
        try {
            const parent = new Group(), feet = new Group();
            parent.add(feet);
            const controller = p.addCharacter({ object: feet, position: [1, 2, 3] });
            expect(feet.position.x).toBe(1);
            parent.scale.x = 0;
            expect(() => controller.teleport([4, 5, 6])).toThrow("invertible");
            expect(controller.position).toEqual([1, 2, 3]);
        } finally { p.dispose(); }
    });
    it("rejects out-of-range and fractional node indices before reading a bone transform", () => {
        const rig = new Skeleton(["n"], [-1], [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
        const animator = new Animator(rig, []);
        try {
            for (const index of [-1, 1, NaN, 0.5]) {
                expect(() => animator.socketPosition(index, new Matrix4())).toThrow("node");
            }
        } finally { animator.dispose(); rig.dispose(); }
    });
});

describe("clip timing", () => {
    it("mixes the marker on its exact 60 Hz block across repeated loops", () => {
        const rig = new Skeleton(["n"], [-1], [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
        const clip = new AnimationClip(rig, "c", 1, [{ node: 0, path: "translation", times: [0, 1], values: [0, 0, 0, 4, 0, 0] }]);
        const animator = new Animator(rig, [clip]);
        const audio = new AudioSystem({ device: false });
        const tone = audio.createTone(440, 0.005);
        try {
            const sounding: number[] = [];
            animator.onMarker("c", 0.5, () => audio.play(tone));
            animator.play("c");
            for (let frame = 1; frame <= 180; ++frame) {
                animator.update(1 / 60);
                if (audio.render(800).some(x => x !== 0)) sounding.push(frame);
            }
            expect(sounding).toEqual([30, 90, 150]);
        } finally { animator.dispose(); rig.dispose(); }
    });
    it("fires non-looping reverse arrivals once and publishes the endpoint before callbacks", () => {
        const rig = new Skeleton(["n"], [-1], [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
        const clip = new AnimationClip(rig, "c", 1, [{ node: 0, path: "translation", times: [0, 1], values: [0, 0, 0, 4, 0, 0] }]);
        const animator = new Animator(rig, [clip]);
        try {
            const events: number[] = [];
            animator.onMarker("c", 0.5, n => events.push(n));
            animator.onFinished = () => events.push(animator.bonePosition(0).x);
            animator.play("c", { loop: false, time: 1, speed: -1 });
            animator.update(0.5);
            expect(events).toEqual([-1]);
            animator.update(0.6);
            animator.update(0.1);
            expect(events).toEqual([-1, 0]);
            expect(animator.progress).toBe(0);
            animator.play("c", { loop: false, restart: true, fade: 0 });
            animator.update(1);
            expect(events).toEqual([-1, 0, 1, 4]);
        } finally { animator.dispose(); rig.dispose(); }
    });
});
