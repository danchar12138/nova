import { captureState, random, Random, registerState, restoreState, stateHash } from "nova";
import { describe, expect, it } from "nova/test";

describe("state branch", () => {
    it("repeats two streams, detaches nested values and restores a JSON round trip", () => {
        let value = { xs: [1] };
        const stale = registerState("__proto__", () => 0);
        const off = registerState("__proto__", () => value, v => { value = v; });
        stale();
        try {
            const start = stateHash().hash;
            const point = JSON.parse(JSON.stringify(captureState()));
            const step = () => value.xs.push(random.next(), point.mathRandom ? Math.random() : 1);
            step();
            const first = value.xs;
            expect(stateHash().hash).not.toBe(start);
            expect(restoreState(point).restored).toEqual(["__proto__"]);
            expect(stateHash().hash).toBe(start);
            step();
            expect(value.xs).toEqual(first);
            expect(point.states["__proto__"].xs).toEqual([1]);
            restoreState(point);
        } finally { off(); }
    });
    it("detects divergence confined to the controlled Math.random stream", () => {
        const point = captureState();
        if (point.mathRandom === null) return;
        const first = stateHash().hash;
        Math.random();
        expect(stateHash().hash).not.toBe(first);
        restoreState(point);
        expect(stateHash().hash).toBe(first);
    });
    it("rejects incompatible snapshots before any writes", () => {
        let writes = 0, readOnly = 1;
        const a = registerState("editable", () => 1, () => { writes++; });
        const b = registerState("observed", () => readOnly);
        try {
            const point = captureState();
            expect(() => restoreState({...point, random: [0,0,0,0]})).toThrow("invalid Random");
            expect(() => restoreState({...point, states: {}})).toThrow("incompatible");
            readOnly++;
            expect(() => restoreState(point)).toThrow("read-only state changed: observed");
            b();
            expect(() => restoreState(point)).toThrow("incompatible");
            expect(writes).toBe(0);
        } finally { a(); b(); }
    });
    it("reports failed setters, divergent readback and incomplete rollback", () => {
        let x = 1, y = 2, corrupt = false;
        const a = registerState("x", () => x, v => { x = corrupt ? -1 : v; random.next(); });
        const b = registerState("y", () => y, v => { y = v; if (v === 2) throw Error("refused"); });
        try {
            const point = captureState();
            x = y = 3;
            const hash = stateHash().hash;
            expect(() => restoreState(point)).toThrow("Rollback verified");
            expect(stateHash().hash).toBe(hash);
            point.states.y = 3;
            corrupt = true;
            expect(() => restoreState(point)).toThrow("Rollback incomplete: readback differs");
        } finally { a(); b(); }
    });
    it("blocks reentry, registration changes and lossy values", () => {
        for (const get of [captureState, () => registerState("leak", () => 1), () => NaN, () => new Date(), () => ({p: new Float32Array(2)})]) {
            const off = registerState("bad", get as () => unknown);
            try { expect(captureState).toThrow("NV-CTL-0002"); } finally { off(); }
        }
    });
    it("rejects sparse, fractional, oversized and negative words without reseeding", () => {
        const r = new Random(5), before = r.state;
        for (const words of [Array(4), [1], [1,2,3.1,4], [1,2,3,-1], [2**32,0,0,1]]) {
            expect(() => r.restore(words)).toThrow("invalid Random");
            expect(r.state).toEqual(before);
        }
    });
});
