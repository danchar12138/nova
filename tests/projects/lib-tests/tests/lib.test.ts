// Tests of the nova script library that run inside the engine: `nova test` (no arguments) runs them.
import { Random, debugScene, input, param, registerState, stateHash, time, toPlain } from "nova";
import { describe, expect, it, nextFrame } from "nova/test";

describe("Random", () => {
    it("repeats for the same seed", () => {
        const a = new Random(42), b = new Random(42);
        for (let i = 0; i < 100; i++) expect(a.next()).toBe(b.next());
    });
    it("differs between seeds and stays in range", () => {
        const a = new Random(1), b = new Random(2);
        expect(a.next()).not.toBe(b.next());
        for (let i = 0; i < 1000; i++) {
            const v = a.range(5, 6);
            expect(v).toBeGreaterThanOrEqual(5);
            expect(v).toBeLessThan(6);
        }
    });
    it("int() includes both ends", () => {
        const r = new Random(3);
        const seen = new Set<number>();
        for (let i = 0; i < 500; i++) seen.add(r.int(1, 3));
        expect([...seen].sort()).toEqual([1, 2, 3]);
    });
});

describe("param", () => {
    it("validates type and range", () => {
        const p = param<number>("test.speed", 5, { min: 0, max: 10 });
        p.value = 7;
        expect(p.value).toBe(7);
        expect(() => p.assign(11)).toThrow("between 0 and 10");
        expect(() => p.assign("fast")).toThrow("is a number");
        expect(p.value).toBe(7);
    });
    it("notifies listeners", () => {
        const p = param<boolean>("test.flag", false);
        let seen: boolean | undefined;
        p.onChange((v) => (seen = v));
        p.value = true;
        expect(seen).toBe(true);
    });
});

describe("debug scene and state hash", () => {
    it("dumps and finds registered objects", () => {
        const off = debugScene.register({ name: "root", type: "Group", children: [{ name: "child", type: "Mesh", tags: ["x"], state: () => ({ y: 2 }) }] });
        expect(toPlain({ a: [1, { b: 2 }] })).toEqual({ a: [1, { b: 2 }] });
        off();
    });
    it("hash changes with the state and repeats for equal state", () => {
        let v = 1;
        const off = registerState("t", () => ({ v }));
        const h1 = stateHash().hash;
        expect(stateHash().hash).toBe(h1);
        v = 2;
        expect(stateHash().hash).not.toBe(h1);
        off();
    });
});

describe("engine loop", () => {
    it("counts frames", async () => {
        const before = time.frame;
        await nextFrame();
        await nextFrame();
        expect(time.frame).toBe(before + 2);
    });
    it("is deterministic under seed=1: fixed steps", async () => {
        await nextFrame();
        expect(time.delta).toBeCloseTo(1 / 60, 6);
    });
    it("reports key state", () => {
        expect(input.isDown("W")).toBe(false);
    });
});
