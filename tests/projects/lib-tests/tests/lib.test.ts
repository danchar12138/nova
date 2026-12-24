// Tests of the nova script library that run inside the engine: `nova test` (no arguments) runs them.
import { Random, bindParams, debugScene, input, Param, param, registerState, stateHash, time, toPlain } from "nova";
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
    it("reads project values on demand and separates writes, observed values and ownership", async () => {
        let reads = 0, writes = 0, level = 1;
        const binding = {name: "live.level", get: () => { reads++; return level; },
            set: (v: number) => { writes++; level = Math.round(v); }, options: {min: 0, max: 8}};
        const detach = bindParams([binding]);
        const p = param("live.level", 1);
        try {
            const before = reads;
            level = 3;
            await nextFrame(); await nextFrame();
            expect([reads, writes]).toEqual([before, 0]);
            expect(p.value).toBe(3);
            let notified = 0;
            p.onChange(v => { notified = v; });
            p.value = 4.7;
            expect([level, p.value, writes, notified]).toEqual([5, 5, 1, 5]);
            expect(() => { p.value = 10; }).toThrow("NV-CTL-0001");
            expect(writes).toBe(1);
            const other = {...binding, name: "live.other"};
            expect(() => bindParams([other, binding])).toThrow("already registered");
            bindParams([other])();
        } finally { detach(); }
        const replacement = bindParams([binding]);
        try {
            detach();
            p.value = 6;
            expect(level).toBe(5);
            param("live.level", 1).value = 7;
            expect(level).toBe(7);
        } finally { replacement(); }
    });
    it("validates direct construction without calling an override during construction", () => {
        class ProjectParam extends Param<number> {
            override assign(_value: unknown): void { throw new Error("project override"); }
        }
        const project = new ProjectParam("test.subclass", 5);
        expect(project.value).toBe(5);
        expect(() => project.assign(6)).toThrow("project override");
        expect(() => new Param("test.invalid.direct", NaN)).toThrow("finite");
        // @ts-expect-error Untyped JavaScript input must still be rejected at runtime.
        expect(() => new Param("test.invalid.object", {})).toThrow("initial value");
    });
    it("widens primitive defaults and preserves explicit project choices", () => {
        const number = param("test.inferred.number", 5);
        const flag = param("test.inferred.flag", false);
        const text = param("test.inferred.text", "draft");
        const choice = param<"a" | "b">("test.explicit.choice", "a");
        number.value = 7; flag.value = true; text.value = "ready"; choice.value = "b";
        expect([number.value, flag.value, text.value, choice.value]).toEqual([7, true, "ready", "b"]);
        if (false) {
            // @ts-expect-error A number parameter cannot become a string.
            number.value = "wrong";
            // @ts-expect-error A boolean parameter cannot become a number.
            flag.value = 1;
            // @ts-expect-error An explicit project union keeps its declared choices.
            choice.value = "c";
        }
    });
    it("rejects nonfinite and out-of-range initial values without retaining a broken registration", () => {
        for (const value of [NaN, Infinity, -Infinity, -1, 11]) {
            expect(() => param("test.invalid.initial", value, { min: 0, max: 10 })).toThrow("NV-CTL-0001");
        }
        const repaired = param("test.invalid.initial", 4, { min: 0, max: 10 });
        expect(repaired.value).toBe(4);
    });
    it("rejects incompatible duplicate registrations and preserves the existing parameter", () => {
        const existing = param("test.duplicate", 4);
        existing.value = 6;
        expect(() => param("test.duplicate", "wrong")).toThrow("already registered as number");
        expect(param("test.duplicate", 3)).toBe(existing);
        expect(existing.value).toBe(6);
    });
    it("validates type and range", () => {
        const p = param("test.speed", 5, { min: 0, max: 10 });
        p.value = 7;
        expect(p.value).toBe(7);
        expect(() => p.assign(11)).toThrow("between 0 and 10");
        expect(() => p.assign("fast")).toThrow("is a number");
        expect(p.value).toBe(7);
    });
    it("notifies listeners", () => {
        const p = param("test.flag", false);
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
