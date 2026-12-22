// The noise library gives the same values on the CPU and in shaders (nova.noise).
import { compareNoise, fs } from "nova";
import { describe, expect, it, waitFrames } from "nova/test";

describe("noise on the GPU", () => {
    it("matches the CPU within float rounding", async () => {
        const pending = compareNoise({ count: 4096, seed: 9 });
        await waitFrames(4);
        const r = await pending;
        fs.writeFile(".nova/p132.json", JSON.stringify(r));
        expect(r.points).toBe(4096);
        for (const [name, e] of Object.entries(r.maxError)) expect(`${name} ${e < 2e-3 ? "ok" : e}`).toBe(`${name} ok`);
    });
});
