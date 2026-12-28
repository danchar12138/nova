import {
    AnimationClip, Animator, MotionDatabase, MotionMatcher, pathTrajectory, Skeleton,
    type MotionDatabaseOptions, type TrajectorySample, type Vec3,
} from "nova";
import { expect, it } from "nova/test";

function rig() {
    return new Skeleton(["a", "b"], [-1, -1], [0,0,0, 0,0,0,1, 1,1,1, 0,1,0, 0,0,0,1, 1,1,1]);
}

const options: MotionDatabaseOptions = { feet: ["a", "b"], contact: (_, speed) => speed < 1.25, sampleRate: 4 };

it("motion matching > exact horizon times, endpoint velocities and nearest frame across short final intervals", () => {
    const skeleton = rig();
    try {
        const clip = new AnimationClip(skeleton, "a", 0.6, [{ node: 0, path: "translation", times: [0, 0.6], values: [0,0,0, 0.6,0,0] }]);
        const source = { clip, speed: () => 1, loop: false };
        const horizon = [0.011, 0.025, 0.031, 0.6];
        const db = new MotionDatabase(skeleton, [source, {...source, loop: true}], { ...options, horizon });
        const matcher = new MotionMatcher(db);
        horizon[0] = 1;
        source.loop = true;
        expect(db.frames.map(f => f.time)).toEqual([0, 0.25, 0.5, 0.6, 0, 0.25, 0.5]);
        expect(db.frames.every(f => !f.contact[0] && f.contact[1])).toBe(true);
        expect(db.frameAt(0, 0.54)).toBe(2);
        expect(db.frameAt(0, 0.56)).toBe(3);
        expect(db.frameAt(0, 12)).toBe(3);
        expect(db.frameAt(1, -0.04)).toBe(4);
        expect(db.frameAt(1, 0.53)).toBe(6);
        expect(db.frameAt(1, 0.6)).toBe(4);
        expect(db.features.length).toBe(7 * 22);
        const trajectory = matcher.predict({speed: 1});
        for (const [i, t] of db.horizon.entries()) {
            expect(db.features[11 + 2*i]).toBeCloseTo(t, 6);
            expect(trajectory[i]!.z).toBeCloseTo(t, 10);
        }
        expect(matcher.search({speed: 1}).cost).toBe(0);
        const still = new AnimationClip(skeleton, "zero", 0, []);
        const fixed = new MotionDatabase(skeleton, [{ clip: still, loop: true, speed: t => t }], options);
        expect(fixed.frameAt(0, -10)).toBe(0);
        expect(fixed.features.every(Number.isFinite)).toBe(true);
        class Source {
            clip = new AnimationClip(skeleton, "ticks", 0.07, []);
            loop = false;
            speed(t: number) { return this.clip.duration - t; }
        }
        const aligned = new MotionDatabase(skeleton, [new Source()], {...options, sampleRate: 100});
        expect(aligned.frames).toHaveLength(8);
        expect(aligned.frames.at(-1)!.time).toBe(0.07);
    } finally { skeleton.dispose(); }
});

it("motion matching > sampled path, measured clip and project score continue into a native pose", () => {
    const skeleton = rig(), animator = new Animator(skeleton);
    try {
        const points: Vec3[] = [[3,2,4], [4,2,4], [4,2,3]];
        const yaw = Math.PI / 2;
        const samples = pathTrajectory(points, yaw, [0.5, 1, 2]);
        const source = (i: number) => ({
            clip: new AnimationClip(skeleton, `c${i}`, 1, [{node: 0, path: "translation", times: [0,1], values: [0,i,0, 1,i,0]}]),
            loop: true, speed: () => 2,
        });
        const db = new MotionDatabase(skeleton, [source(0), { ...source(1), trajectory: () => samples }],
            { ...options, horizon: [0.25, 0.5, 1] });
        const matcher = new MotionMatcher(db), path = {points, yaw};
        const predicted = matcher.predict({speed: 2, path});
        expect(predicted).toEqual(samples);
        expect(predicted[2]!.x).toBeCloseTo(1);
        expect(predicted[2]!.yaw).toBeCloseTo(Math.PI / 2);
        expect(matcher.predict({speed: 2, path: {...path, maxDistance: 1}})[2]).toEqual(samples[1]);
        expect(matcher.search({speed: 2, path}).frame).toBe(4);
        expect(matcher.search({speed: 2, current: 2, path}).frame).toBe(6);
        predicted[2] = {x: 0, z: 2, yaw: 0};
        expect(matcher.search({speed: 2, trajectory: predicted}).frame).toBe(0);
        expect(matcher.search({speed: 2, path}).cost).toBe(0);
        const seen: number[] = [];
        const result = matcher.search({speed: 2, path, score: (f, c) => {
            seen.push(f);
            return f === 6 ? 0 : c + 1;
        }}, 1, 0);
        expect(seen).toEqual([1, 4, 5, 6, 7]);
        expect(result.stayCost).toBeGreaterThan(1);
        expect(result.frame).toBe(6);
        const sample = result.sample!;
        sample.contact[0] = true;
        expect(db.frames[6]!.contact[0]).toBe(false);
        animator.evaluatePose({layers: [sample]});
        expect(animator.bonePosition(0).x).toBeCloseTo(0.5);
        expect(animator.bonePosition(0).y).toBe(1);
        animator.play(sample.clip, sample).update(0.25);
        expect(animator.bonePosition(0).x).toBeCloseTo(0.75);
        const nested = matcher.search({speed: 2, path, score: (f, cost) => {
            if (f === 0) expect(matcher.search({speed: 2}).frame).toBe(0);
            return cost;
        }});
        expect(nested.frame).toBe(4);
        expect(nested.cost).toBe(0);
        matcher.weights.fill(0);
        expect(matcher.search({speed: 2, path}).frame).toBe(0);
        expect(new MotionMatcher(db).search({speed: 2, path}).frame).toBe(4);
        expect(matcher.search({speed: 2, score: () => Infinity})).toEqual({frame: -1, cost: Infinity, stayCost: Infinity, sample: null});
    } finally { animator.dispose(); skeleton.dispose(); }
});

it("motion matching > validate sources and queries before ranking, recover after rejected edits", () => {
    const skeleton = rig();
    try {
        const clip = new AnimationClip(skeleton, "a", 1, []);
        const s = {clip, loop: false, speed: () => 0};
        const build = (trajectory: () => TrajectorySample[]) => new MotionDatabase(skeleton, [{...s, trajectory}], options);
        expect(() => build(() => [])).toThrow("expected 3");
        expect(() => new MotionDatabase(skeleton, [{...s, turn: () => NaN}], options)).toThrow("turn");
        expect(() => new MotionDatabase(skeleton, [{...s, speed: () => Infinity}], options)).toThrow("speed");
        expect(() => new MotionDatabase(skeleton, [s], {...options, horizon: [1, 1]})).toThrow("horizon");
        const db = new MotionDatabase(skeleton, [s], options), m = new MotionMatcher(db);
        expect(() => db.frameAt(1, 0)).toThrow("index");
        expect(() => m.search({speed: 1, current: db.frames.length})).toThrow("current");
        expect(() => m.search({speed: 1}, -2)).toThrow("stay");
        expect(() => m.search({speed: 1}, -1, 1)).toThrow("excluded");
        expect(() => m.search({speed: NaN})).toThrow("speed");
        expect(() => m.search({speed: 1, score: () => NaN})).toThrow("frame 0");
        expect(() => m.search({speed: 1, score: () => { throw new Error("project rejected"); }})).toThrow("project rejected");
        expect(() => m.search({speed: 1, path: {points: [[0,0,0]], yaw: 0, maxDistance: -1}})).toThrow("distance");
        expect(() => m.search({speed: 1, trajectory: [], desiredSpeed: 2})).toThrow("trajectory");
        expect(() => m.search({speed: 1, path: {points: [[0,0,0]], yaw: 0}, desiredTurn: 1})).toThrow("desiredTurn");
        const measured = m.predict({speed: 0});
        measured[1]!.yaw = NaN;
        expect(() => m.search({speed: 0, trajectory: measured})).toThrow("sample 1");
        m.weights[3] = -1;
        expect(() => m.search({speed: 0})).toThrow("weight 3");
        m.weights[3] = 0;
        m.responsiveness = 0;
        expect(() => m.search({speed: 0})).toThrow("responsiveness");
        measured[1]!.yaw = 0;
        expect(m.search({speed: 0, trajectory: measured}, 0, 0)).toEqual({frame: -1, cost: Infinity, stayCost: 0, sample: null});
        m.responsiveness = 1;
        expect(m.search({speed: 0}).cost).toBe(0);
    } finally { skeleton.dispose(); }
});

it("motion matching > preserve 3D distance and accumulated yaw through vertical segments, duplicates and skipped corners", () => {
    const points: Vec3[] = [[1,1,1], [1,1,1], [1,4,5], [1,5,5], [2,5,5], [2,5,4], [1,5,4]];
    const samples = pathTrajectory(points, 0, [0, 2.5, 6, 6, 100]);
    expect(samples[0]).toEqual({ x: 0, z: 0, yaw: 0 });
    expect(samples[1]!.z).toBeCloseTo(2);
    expect(samples[2]).toEqual({ x: 0, z: 4, yaw: 0 });
    expect(samples[3]).toEqual(samples[2]);
    expect(samples[4]!.yaw).toBeCloseTo(1.5 * Math.PI);
    expect(samples[4]!.z).toBe(3);
    expect(() => pathTrajectory([], 0, [1])).toThrow("origin");
    expect(() => pathTrajectory(points, 0, [1,0])).toThrow("distances");
    expect(() => pathTrajectory(points, 0, [-1])).toThrow("distances");
    expect(() => pathTrajectory([[0,0,NaN]], 0, [1])).toThrow("XYZ");
});

it("motion matching > float key boundaries keep the final pose for interpolated and held tracks", () => {
    const skeleton = rig(), animator = new Animator(skeleton);
    try {
        for (const step of [false, true]) {
            const clip = new AnimationClip(skeleton, "end", .6, [{node:0, path:"translation", step, times:[0,.6], values:[0,0,0, 3,2,1]}]);
            for (const time of [.6, Math.fround(.6), .61]) {
                animator.evaluatePose({layers:[{clip,time}]});
                expect(Array.from(animator.readLocal().slice(0,3))).toEqual([3,2,1]);
            }
            animator.evaluatePose({layers:[{clip,time:.3}]});
            expect(animator.readLocal()[0]).toBe(step ? 0 : 1.5);
        }
        for (const times of [[], [.6,.2]]) {
            expect(() => new AnimationClip(skeleton, "bad", 1, [{node:0, path:"translation", times, values:times.flatMap(() => [0,0,0])}])).toThrow("key times");
        }
    } finally { animator.dispose(); skeleton.dispose(); }
});
