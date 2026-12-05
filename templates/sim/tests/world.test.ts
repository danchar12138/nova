// The colony without a window: a run is deterministic per seed, ants find food, and scent helps.
import { random } from "nova";
import { describe, expect, it } from "nova/test";
import { World } from "../src/world";

function run(seed: number, options = {}): World {
    random.reseed(seed);
    const w = new World(options);
    while (!w.finished) w.step();
    return w;
}

describe("colony", () => {
    it("the same seed gives the same colony", () => {
        expect(run(5).snapshot()).toBe(run(5).snapshot());
        expect(run(5).snapshot()).not.toBe(run(6).snapshot());
    });

    it("ants bring food home", () => {
        const w = run(1);
        expect(w.delivered).toBeGreaterThan(0);
        expect(w.delivered).toBeLessThanOrEqual(w.totalFood);
        expect(w.steps).toBeLessThanOrEqual(w.options.maxSteps);
    });

    it("following the scent beats wandering (on average over a few seeds)", () => {
        const mean = (follow: number): number => {
            let sum = 0;
            for (let seed = 1; seed <= 8; seed++) sum += run(seed, { follow, maxSteps: 1500 }).delivered;
            return sum / 8;
        };
        expect(mean(0.9)).toBeGreaterThan(mean(0));
    });
});
